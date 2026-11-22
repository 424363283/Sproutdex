package ops

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"database/sql"
	"encoding/base32"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const (
	staffSaltLength = 16
	staffHashLength = 32
	staffMFACookie  = "sprout_ops_mfa"
	staffMFATTL     = 5 * time.Minute
)

type staffLocalAuth struct {
	secrets cipher.AEAD
	hashers chan struct{}
	scope   string
}

func newStaffLocalAuth(key string) (*staffLocalAuth, error) {
	if key == "" {
		return nil, nil
	}
	decoded, err := hex.DecodeString(key)
	if err != nil || len(decoded) != 32 {
		return nil, errors.New("SPROUT_OPS_AUTH_KEY must be 32 random bytes encoded as 64 hex characters")
	}
	block, err := aes.NewCipher(decoded)
	if err != nil {
		return nil, err
	}
	secrets, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &staffLocalAuth{
		secrets: secrets,
		hashers: make(chan struct{}, 4),
		scope:   "local:" + digest(string(decoded)),
	}, nil
}

func (auth *staffLocalAuth) encryptTOTP(subject string) ([]byte, error) {
	var key [20]byte
	if _, err := rand.Read(key[:]); err != nil {
		return nil, err
	}
	nonce := make([]byte, auth.secrets.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return auth.secrets.Seal(nonce, nonce, key[:], []byte(subject)), nil
}

func (auth *staffLocalAuth) decryptTOTP(subject string, secret []byte) ([]byte, error) {
	nonceSize := auth.secrets.NonceSize()
	if len(secret) < nonceSize {
		return nil, errors.New("invalid encrypted staff authenticator")
	}
	return auth.secrets.Open(nil, secret[:nonceSize], secret[nonceSize:], []byte(subject))
}

func validStaffPassword(password string) bool {
	return len(password) <= 128 && utf8.RuneCountInString(password) >= 12
}

func staffPasswordHash(password string, salt []byte) []byte {
	return argon2.IDKey([]byte(password), salt, 2, 19*1024, 1, staffHashLength)
}

func hashNewStaffPassword(password string) ([]byte, error) {
	salt := make([]byte, staffSaltLength)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return append(salt, staffPasswordHash(password, salt)...), nil
}

func validTOTPCode(code string) bool {
	if len(code) != 6 {
		return false
	}
	for _, digit := range code {
		if digit < '0' || digit > '9' {
			return false
		}
	}
	return true
}

func totpAtCounter(key []byte, counter int64) string {
	var movingFactor [8]byte
	binary.BigEndian.PutUint64(movingFactor[:], uint64(counter))
	mac := hmac.New(sha1.New, key)
	_, _ = mac.Write(movingFactor[:])
	sum := mac.Sum(nil)
	offset := int(sum[len(sum)-1] & 15)
	truncated := binary.BigEndian.Uint32(sum[offset:]) & 0x7fffffff
	return fmt.Sprintf("%06d", truncated%1000000)
}

func staffTOTPCounter(now time.Time, key []byte, code string) (int64, bool) {
	current := now.Unix() / 30
	for counter := current + 1; counter >= current-1; counter-- {
		if secureEqual(totpAtCounter(key, counter), code) {
			return counter, true
		}
	}
	return 0, false
}

func encodedStaffTOTP(key []byte) string {
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(key)
}

func (s *Server) staffAuthMethods(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"local": s.localAuth != nil, "oidc": s.oidc != nil})
}

func (s *Server) allowLocalStaff(w http.ResponseWriter) bool {
	if s.localAuth == nil {
		fail(w, http.StatusServiceUnavailable, "staff_auth_unconfigured")
		return false
	}
	return true
}

func (auth *staffLocalAuth) tryHasher(w http.ResponseWriter) bool {
	select {
	case auth.hashers <- struct{}{}:
		return true
	default:
		w.Header().Set("Retry-After", "2")
		fail(w, http.StatusTooManyRequests, "too_many_attempts")
		return false
	}
}

func (s *Server) allowStaffAttempt(w http.ResponseWriter, r *http.Request, operation, account string) bool {
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "start staff attempt check", err)
		return false
	}
	defer tx.Rollback()
	var attempts int
	for _, limit := range []struct {
		key     string
		seconds int
		maximum int
	}{
		{operation + "/all", 60, 60},
		{operation + "/" + digest(account), 300, 8},
	} {
		err = tx.QueryRowContext(ctx, `INSERT INTO staff_auth_limits (bucket, attempts, expires_at)
			VALUES ($1, 1, now() + $2 * interval '1 second')
			ON CONFLICT (bucket) DO UPDATE SET
				attempts = CASE WHEN staff_auth_limits.expires_at <= now() THEN 1
					ELSE least(staff_auth_limits.attempts + 1, $3 + 1) END,
				expires_at = CASE WHEN staff_auth_limits.expires_at <= now() THEN EXCLUDED.expires_at
					ELSE staff_auth_limits.expires_at END
			RETURNING attempts`, limit.key, limit.seconds, limit.maximum).Scan(&attempts)
		if err != nil {
			s.serverError(w, "check staff attempts", err)
			return false
		}
		if attempts > limit.maximum {
			if err := tx.Commit(); err != nil {
				s.serverError(w, "commit staff attempts", err)
				return false
			}
			w.Header().Set("Retry-After", strconv.Itoa(limit.seconds))
			fail(w, http.StatusTooManyRequests, "too_many_attempts")
			return false
		}
	}
	if err := tx.Commit(); err != nil {
		s.serverError(w, "commit staff attempts", err)
		return false
	}
	return true
}

type localStaffCredential struct {
	subject     string
	displayName string
	encrypted   []byte
}

func (s *Server) authenticateStaffPassword(w http.ResponseWriter, r *http.Request, username, password string) (localStaffCredential, bool) {
	var credential localStaffCredential
	username = normalizeStaffUsername(username)
	if !staffUsername.MatchString(username) || password == "" || len(password) > 128 {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return credential, false
	}
	if !s.allowStaffAttempt(w, r, "login", username) || !s.localAuth.tryHasher(w) {
		return credential, false
	}
	defer func() { <-s.localAuth.hashers }()

	var passwordHash []byte
	err := s.db.QueryRowContext(r.Context(), `SELECT subject, display_name, password_hash, totp_secret
		FROM staff_credentials WHERE username = $1`, username).
		Scan(&credential.subject, &credential.displayName, &passwordHash, &credential.encrypted)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		s.serverError(w, "load staff credentials", err)
		return credential, false
	}
	if len(passwordHash) != staffSaltLength+staffHashLength {
		passwordHash = make([]byte, staffSaltLength+staffHashLength)
	}
	computed := staffPasswordHash(password, passwordHash[:staffSaltLength])
	match := subtle.ConstantTimeCompare(computed, passwordHash[staffSaltLength:]) == 1
	if err != nil || !match {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return credential, false
	}
	return credential, true
}

func (s *Server) staffPasswordLogin(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	if !validTOTPCode(input.Code) {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}
	if credential, ok := s.authenticateStaffPassword(w, r, input.Username, input.Password); ok {
		s.finishStaffPasswordLogin(w, r, credential, input.Code, "")
	}
}

func (s *Server) startStaffPasswordLogin(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	credential, ok := s.authenticateStaffPassword(w, r, input.Username, input.Password)
	if !ok {
		return
	}
	token, err := randomHex(32)
	if err != nil {
		s.serverError(w, "generate staff login challenge", err)
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "start staff login challenge", err)
		return
	}
	defer tx.Rollback()
	if err := lockStaffSubject(ctx, tx, credential.subject); err != nil {
		s.serverError(w, "lock staff login challenge", err)
		return
	}
	role, err := s.resolveStaffRole(ctx, tx, credential.subject)
	if err != nil {
		s.serverError(w, "validate staff login challenge role", err)
		return
	}
	if !approvedRole(role) {
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}
	if previous := sessionToken(r, staffMFACookie); previous != "" {
		if _, err := tx.ExecContext(ctx, "DELETE FROM staff_login_challenges WHERE token_digest=$1 AND subject=$2",
			digest(previous), credential.subject); err != nil {
			s.serverError(w, "replace staff login challenge", err)
			return
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO staff_login_challenges (token_digest, subject, auth_scope, expires_at)
		VALUES ($1, $2, $3, $4)`, digest(token), credential.subject, s.localAuth.scope, time.Now().Add(staffMFATTL)); err != nil {
		s.serverError(w, "store staff login challenge", err)
		return
	}
	if err := tx.Commit(); err != nil {
		s.serverError(w, "commit staff login challenge", err)
		return
	}
	s.setStaffMFACookie(w, token, int(staffMFATTL.Seconds()))
	writeJSON(w, http.StatusOK, map[string]string{"challengeId": staffChallengeID(token)})
}

func staffChallengeID(token string) string {
	return digest("staff-login-page:" + token)
}

func (s *Server) setStaffMFACookie(w http.ResponseWriter, token string, maxAge int) {
	http.SetCookie(w, sessionCookie(staffMFACookie, "/admin-api/login", token, maxAge,
		s.adminOrigin.Scheme == "https", http.SameSiteStrictMode))
}

func (s *Server) verifyStaffLoginCode(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Code        string `json:"code"`
		ChallengeID string `json:"challengeId"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	token := sessionToken(r, staffMFACookie)
	if token == "" || !secureEqual(input.ChallengeID, staffChallengeID(token)) {
		fail(w, http.StatusUnauthorized, "login_challenge_expired")
		return
	}
	challenge := digest(token)
	var credential localStaffCredential
	err := s.db.QueryRowContext(r.Context(), `SELECT c.subject, c.display_name, c.totp_secret
		FROM staff_login_challenges challenge JOIN staff_credentials c USING (subject)
		WHERE challenge.token_digest = $1 AND challenge.auth_scope = $2 AND challenge.expires_at > now()`,
		challenge, s.localAuth.scope).Scan(&credential.subject, &credential.displayName, &credential.encrypted)
	if errors.Is(err, sql.ErrNoRows) {
		s.setStaffMFACookie(w, "", -1)
		fail(w, http.StatusUnauthorized, "login_challenge_expired")
		return
	}
	if err != nil {
		s.serverError(w, "load staff login challenge", err)
		return
	}
	if !validTOTPCode(input.Code) {
		fail(w, http.StatusUnauthorized, "invalid_code")
		return
	}
	if s.allowStaffAttempt(w, r, "login-totp", credential.subject) {
		s.finishStaffPasswordLogin(w, r, credential, input.Code, challenge)
	}
}

func (s *Server) finishStaffPasswordLogin(w http.ResponseWriter, r *http.Request, credential localStaffCredential, code, challenge string) {
	key, err := s.localAuth.decryptTOTP(credential.subject, credential.encrypted)
	if err != nil {
		s.serverError(w, "decrypt staff authenticator", err)
		return
	}
	counter, ok := staffTOTPCounter(time.Now(), key, code)
	if !ok {
		staffTOTPError(w, challenge, "invalid_code")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "start local staff login", err)
		return
	}
	defer tx.Rollback()
	if err := lockStaffSubject(ctx, tx, credential.subject); err != nil {
		s.serverError(w, "lock local staff role", err)
		return
	}
	role, err := s.resolveStaffRole(ctx, tx, credential.subject)
	if err != nil {
		s.serverError(w, "load local staff role", err)
		return
	}
	if !approvedRole(role) {
		staffTOTPError(w, challenge, "login_challenge_expired")
		return
	}
	if isPartnerRequest(r) && !s.canManagePartners(credential.subject, role) {
		fail(w, http.StatusForbidden, "partner_staff_required")
		return
	}
	var subject string
	if challenge != "" {
		err := tx.QueryRowContext(ctx, `DELETE FROM staff_login_challenges WHERE token_digest = $1
			AND subject = $2 AND auth_scope = $3 AND expires_at > now() RETURNING subject`,
			challenge, credential.subject, s.localAuth.scope).Scan(&subject)
		if errors.Is(err, sql.ErrNoRows) {
			fail(w, http.StatusUnauthorized, "login_challenge_expired")
			return
		}
		if err != nil {
			s.serverError(w, "consume staff login challenge", err)
			return
		}
	}
	err = tx.QueryRowContext(ctx, `UPDATE staff_credentials SET last_counter = $2
		WHERE subject = $1 AND last_counter < $2 AND totp_secret = $3 RETURNING subject`,
		credential.subject, counter, credential.encrypted).Scan(&subject)
	if errors.Is(err, sql.ErrNoRows) {
		staffTOTPError(w, challenge, "code_already_used")
		return
	}
	if err != nil {
		s.serverError(w, "consume staff verification code", err)
		return
	}
	secret, err := createStaffSession(ctx, tx, r, credential.subject, credential.displayName, s.localAuth.scope)
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "commit local staff login", err)
		return
	}
	if challenge != "" {
		s.setStaffMFACookie(w, "", -1)
	}
	s.setStaffSession(w, r, secret)
	w.WriteHeader(http.StatusNoContent)
}

func staffTOTPError(w http.ResponseWriter, challenge, reason string) {
	if challenge == "" {
		reason = "invalid_credentials"
	}
	fail(w, http.StatusUnauthorized, reason)
}
