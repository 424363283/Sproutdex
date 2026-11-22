package ops

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const invitationMinutes = 30

var (
	staffUsername         = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,63}$`)
	errStaffUsernameTaken = errors.New("staff username is already enrolled or invited")
	errStaffBootstrapped  = errors.New("a local superadmin is already enrolled")
)

type StaffInvitation struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func normalizeStaffUsername(username string) string {
	return strings.ToLower(strings.TrimSpace(username))
}

// BootstrapStaff issues an invitation for the first local superadmin.
// The caller is responsible for delivering the one-time token securely.
func BootstrapStaff(ctx context.Context, db *sql.DB, username, key string) (StaffInvitation, error) {
	auth, err := newStaffLocalAuth(key)
	if err != nil {
		return StaffInvitation{}, err
	}
	if auth == nil {
		return StaffInvitation{}, errors.New("SPROUT_OPS_AUTH_KEY is required to enroll a local superadmin")
	}
	username = normalizeStaffUsername(username)
	if !staffUsername.MatchString(username) {
		return StaffInvitation{}, errors.New("superadmin username must contain 3–64 letters, digits, periods, underscores or hyphens, and start with a letter or digit")
	}
	return createStaffInvitation(ctx, db, auth, "local-bootstrap", username, username, superadminRole)
}

func lockStaffEnrollment(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(1919202869)")
	return err
}

func createStaffInvitation(ctx context.Context, db *sql.DB, auth *staffLocalAuth, actor, username, name, role string) (StaffInvitation, error) {
	var invitation StaffInvitation
	token, err := randomHex(32)
	if err != nil {
		return invitation, err
	}
	id, err := randomHex(16)
	if err != nil {
		return invitation, err
	}
	subject := localStaffPrefix + id
	encrypted, err := auth.encryptTOTP(subject)
	if err != nil {
		return invitation, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return invitation, err
	}
	defer tx.Rollback()
	if err := lockStaffEnrollment(ctx, tx); err != nil {
		return invitation, err
	}
	if role == superadminRole {
		var enrolled bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM staff_roles JOIN staff_credentials USING (subject) WHERE role = $1
		)`, superadminRole).Scan(&enrolled)
		if err != nil {
			return invitation, err
		}
		if enrolled {
			return invitation, errStaffBootstrapped
		}
		// A new bootstrap invitation replaces any pending local superadmin invitation.
		if _, err := tx.ExecContext(ctx, "DELETE FROM staff_invitations WHERE role = $1", superadminRole); err != nil {
			return invitation, err
		}
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM staff_invitations WHERE username = $1 AND expires_at <= now()", username); err != nil {
		return invitation, err
	}
	err = tx.QueryRowContext(ctx, `INSERT INTO staff_invitations
		(token_digest, subject, username, display_name, role, totp_secret, expires_at)
		SELECT $1, $2, $3, $4, $5, $6, now() + $7 * interval '1 minute'
		WHERE NOT EXISTS (SELECT 1 FROM staff_credentials WHERE username = $3)
		ON CONFLICT (username) DO NOTHING RETURNING expires_at`,
		digest(token), subject, username, name, role, encrypted, invitationMinutes).Scan(&invitation.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return invitation, errStaffUsernameTaken
	}
	if err != nil {
		return invitation, err
	}
	if err := audit(ctx, tx, actor, "invite_staff", "staff/"+subject+"/role/"+role, ""); err != nil {
		return invitation, err
	}
	if err := tx.Commit(); err != nil {
		return invitation, err
	}
	invitation.Token = token
	return invitation, nil
}

func (s *Server) inviteStaff(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "superadmin_required")
		return
	}
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Username string `json:"username"`
		Name     string `json:"name"`
		Role     string `json:"role"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	input.Username = normalizeStaffUsername(input.Username)
	input.Name = strings.TrimSpace(input.Name)
	if !staffUsername.MatchString(input.Username) {
		fail(w, http.StatusBadRequest, "invalid_username")
		return
	}
	if len(input.Name) > 160 || strings.IndexFunc(input.Name, unicode.IsControl) >= 0 {
		fail(w, http.StatusBadRequest, "invalid_payload")
		return
	}
	if !assignableStaffRole(input.Role) {
		fail(w, http.StatusBadRequest, "invalid_role")
		return
	}
	if input.Name == "" {
		input.Name = input.Username
	}
	invitation, err := createStaffInvitation(r.Context(), s.db, s.localAuth, staff.Subject, input.Username, input.Name, input.Role)
	if errors.Is(err, errStaffUsernameTaken) {
		fail(w, http.StatusConflict, "username_taken")
		return
	}
	if err != nil {
		s.serverError(w, "invite local staff", err)
		return
	}
	writeJSON(w, http.StatusCreated, invitation)
}

func validStaffInvitationToken(token string) bool {
	if len(token) != 64 {
		return false
	}
	_, err := hex.DecodeString(token)
	return err == nil
}

type staffEnrollment struct {
	Username string `json:"username"`
	Secret   string `json:"secret"`
	URI      string `json:"uri"`
}

func (s *Server) loadEnrollment(w http.ResponseWriter, r *http.Request, token, operation string) (string, string, []byte, bool) {
	if !validStaffInvitationToken(token) {
		fail(w, http.StatusBadRequest, "invalid_invitation")
		return "", "", nil, false
	}
	if !s.allowStaffAttempt(w, r, operation, token) {
		return "", "", nil, false
	}
	var subject, username string
	var encrypted []byte
	err := s.db.QueryRowContext(r.Context(), `SELECT subject, username, totp_secret
		FROM staff_invitations WHERE token_digest = $1 AND expires_at > now()`, digest(token)).
		Scan(&subject, &username, &encrypted)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusBadRequest, "invalid_invitation")
		return "", "", nil, false
	}
	if err != nil {
		s.serverError(w, "load staff invitation", err)
		return "", "", nil, false
	}
	return subject, username, encrypted, true
}

func (s *Server) startStaffEnrollment(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Token string `json:"token"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	subject, username, encrypted, ok := s.loadEnrollment(w, r, input.Token, "enrollment-start")
	if !ok {
		return
	}
	key, err := s.localAuth.decryptTOTP(subject, encrypted)
	if err != nil {
		s.serverError(w, "decrypt staff invitation authenticator", err)
		return
	}
	const issuer = "Sprout Ops"
	secret := encodedStaffTOTP(key)
	uri := url.URL{Scheme: "otpauth", Host: "totp", Path: "/" + issuer + ":" + username}
	uri.RawQuery = url.Values{
		"secret": {secret}, "issuer": {issuer}, "algorithm": {"SHA1"}, "digits": {"6"}, "period": {"30"},
	}.Encode()
	writeJSON(w, http.StatusOK, staffEnrollment{Username: username, Secret: secret, URI: uri.String()})
}

func (s *Server) finishStaffEnrollment(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalStaff(w) {
		return
	}
	var input struct {
		Token    string `json:"token"`
		Password string `json:"password"`
		Code     string `json:"code"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	if !validStaffPassword(input.Password) {
		fail(w, http.StatusBadRequest, "invalid_password")
		return
	}
	if !validTOTPCode(input.Code) {
		fail(w, http.StatusBadRequest, "invalid_code")
		return
	}
	subject, _, encrypted, ok := s.loadEnrollment(w, r, input.Token, "enrollment-finish")
	if !ok {
		return
	}
	key, err := s.localAuth.decryptTOTP(subject, encrypted)
	if err != nil {
		s.serverError(w, "decrypt staff enrollment authenticator", err)
		return
	}
	counter, ok := staffTOTPCounter(time.Now(), key, input.Code)
	if !ok {
		fail(w, http.StatusBadRequest, "invalid_code")
		return
	}
	if !s.localAuth.tryHasher(w) {
		return
	}
	hash, err := hashNewStaffPassword(input.Password)
	<-s.localAuth.hashers
	if err != nil {
		s.serverError(w, "hash staff enrollment password", err)
		return
	}
	session, err := s.completeStaffEnrollment(r, digest(input.Token), hash, counter)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusBadRequest, "invalid_invitation")
		return
	}
	if err != nil {
		s.serverError(w, "complete staff enrollment", err)
		return
	}
	s.setStaffSession(w, r, session)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) completeStaffEnrollment(r *http.Request, tokenDigest string, hash []byte, counter int64) (string, error) {
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if err := lockStaffEnrollment(ctx, tx); err != nil {
		return "", err
	}
	var subject, username, name, role string
	var encrypted []byte
	err = tx.QueryRowContext(ctx, `DELETE FROM staff_invitations WHERE token_digest = $1 AND expires_at > now()
		RETURNING subject, username, display_name, role, totp_secret`, tokenDigest).
		Scan(&subject, &username, &name, &role, &encrypted)
	if err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO staff_roles(subject, role) VALUES ($1, $2)", subject, role); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO staff_credentials
		(subject, username, display_name, password_hash, totp_secret, last_counter) VALUES ($1, $2, $3, $4, $5, $6)`,
		subject, username, name, hash, encrypted, counter); err != nil {
		return "", err
	}
	if err := audit(ctx, tx, subject, "enroll_staff", "staff/"+subject+"/role/"+role, ""); err != nil {
		return "", err
	}
	session, err := createStaffSession(ctx, tx, r, subject, name, s.localAuth.scope)
	if err != nil {
		return "", err
	}
	return session, tx.Commit()
}
