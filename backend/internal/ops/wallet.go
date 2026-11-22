package ops

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"golang.org/x/crypto/sha3"
)

func walletSessionCookie(r *http.Request) (name, path, site string) {
	if isPartnerRequest(r) {
		return "sprout_partner_wallet", "/partner-api", "partners"
	}
	return walletCookie, "/v1", "trade"
}

const walletCookie = "sprout_wallet"
const walletTTL = 12 * time.Hour

type walletUser struct {
	ID      int64  `json:"-"`
	Address string `json:"address"`
	Mode    string `json:"mode"`
}

func keccak(data []byte) []byte {
	hash := sha3.NewLegacyKeccak256()
	_, _ = hash.Write(data)
	return hash.Sum(nil)
}

func displayAddress(address string) string {
	value := []byte(address[2:])
	checksum := hex.EncodeToString(keccak(value))
	for i, c := range value {
		if c >= 'a' && c <= 'f' && checksum[i] >= '8' {
			value[i] -= 'a' - 'A'
		}
	}
	return "0x" + string(value)
}

func signedAddress(message, signature string) (string, error) {
	if len(signature) != 132 || !strings.HasPrefix(signature, "0x") {
		return "", errors.New("invalid signature encoding")
	}
	body, err := hex.DecodeString(signature[2:])
	if err != nil {
		return "", err
	}
	recovery := body[64]
	switch recovery {
	case 0, 1:
		recovery += 27
	case 27, 28:
	default:
		return "", errors.New("invalid signature recovery")
	}
	compact := make([]byte, 65)
	compact[0] = recovery
	copy(compact[1:], body[:64])
	hash := keccak([]byte("\x19Ethereum Signed Message:\n" + strconv.Itoa(len(message)) + message))
	key, _, err := ecdsa.RecoverCompact(compact, hash)
	if err != nil {
		return "", err
	}
	hashedKey := keccak(key.SerializeUncompressed()[1:])
	return "0x" + hex.EncodeToString(hashedKey[12:]), nil
}

func sessionToken(r *http.Request, name string) string {
	cookie, err := r.Cookie(name)
	if err != nil || len(cookie.Value) != 64 {
		return ""
	}
	return cookie.Value
}

func sessionCookie(name, path, value string, seconds int, secure bool, sameSite http.SameSite) *http.Cookie {
	return &http.Cookie{Name: name, Value: value, Path: path, HttpOnly: true, Secure: secure, SameSite: sameSite, MaxAge: seconds}
}

func (s *Server) walletChallenge(w http.ResponseWriter, r *http.Request) {
	origin := s.tradeOrigin
	purpose := "Sign in to access your Sprout funding records and inbox."
	if isPartnerRequest(r) {
		origin = s.partnerOrigin
		purpose = "Sign in to the Sprout Partner Center."
	}
	var req struct {
		Address string `json:"address"`
		Mode    string `json:"mode"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	address := strings.ToLower(req.Address)
	if !validMode(req.Mode) || !addressPattern.MatchString(address) || address == "0x"+strings.Repeat("0", 40) {
		fail(w, http.StatusBadRequest, "invalid_wallet")
		return
	}
	now := time.Now().UTC().Truncate(time.Second)
	expires := now.Add(5 * time.Minute)
	nonce, err := randomHex(16)
	if err != nil {
		s.serverError(w, "wallet nonce", err)
		return
	}
	chain := 42161
	if req.Mode == "testnet" {
		chain = 421614
	}
	message := fmt.Sprintf("%s wants you to sign in with your Ethereum account:\n%s\n\n%s This signature does not move assets.\n\nURI: %s\nVersion: 1\nChain ID: %d\nNonce: %s\nIssued At: %s\nExpiration Time: %s",
		origin.Host, displayAddress(address), purpose, origin.String(), chain, nonce, now.Format(time.RFC3339), expires.Format(time.RFC3339))
	result, err := s.db.ExecContext(r.Context(), `
		INSERT INTO wallet_challenges (digest, mode, address, expires_at)
		SELECT $1, $2, $3, $4 FROM (
			SELECT count(*) AS pending FROM wallet_challenges WHERE mode = $2 AND address = $3 AND expires_at > now()
		) AS active WHERE active.pending < 10`, digest(message), req.Mode, address, expires)
	if err != nil {
		s.serverError(w, "wallet challenge", err)
		return
	}
	if affected, err := result.RowsAffected(); err != nil || affected == 0 {
		fail(w, http.StatusTooManyRequests, "too_many_challenges")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"message": message})
}

func (s *Server) verifyWallet(w http.ResponseWriter, r *http.Request) {
	origin := s.tradeOrigin
	if isPartnerRequest(r) {
		origin = s.partnerOrigin
	}
	var req struct {
		Message   string `json:"message"`
		Signature string `json:"signature"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if len(req.Message) > 2048 || !strings.HasPrefix(req.Message, origin.Host+" wants you to sign in with your Ethereum account:\n") ||
		!strings.Contains(req.Message, "\nURI: "+origin.String()+"\n") {
		fail(w, http.StatusBadRequest, "invalid_challenge")
		return
	}
	address, err := signedAddress(req.Message, req.Signature)
	if err != nil {
		fail(w, http.StatusUnauthorized, "invalid_signature")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "wallet transaction", err)
		return
	}
	defer tx.Rollback()
	var user walletUser
	err = tx.QueryRowContext(ctx, `DELETE FROM wallet_challenges
		WHERE digest = $1 AND address = $2 AND expires_at > now() RETURNING mode, address`,
		digest(req.Message), address).Scan(&user.Mode, &user.Address)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusUnauthorized, "invalid_challenge")
		return
	}
	if err != nil {
		s.serverError(w, "verify challenge", err)
		return
	}
	// A broadcast uses the registration time as its audience cutoff. Hold a
	// shared lock through registration so its timestamp agrees with commit order.
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock_shared($1)", noticeEventLock); err != nil {
		s.serverError(w, "lock wallet registration", err)
		return
	}
	err = tx.QueryRowContext(ctx, `INSERT INTO wallet_users (mode, address, created_at, last_seen_at)
		VALUES ($1, $2, clock_timestamp(), clock_timestamp())
		ON CONFLICT (mode, address) DO UPDATE SET last_seen_at = clock_timestamp() RETURNING id`, user.Mode, user.Address).Scan(&user.ID)
	if err != nil {
		s.serverError(w, "wallet identity", err)
		return
	}
	token, err := randomHex(32)
	if err != nil {
		s.serverError(w, "wallet session token", err)
		return
	}
	cookie, cookiePath, site := walletSessionCookie(r)
	old := sessionToken(r, cookie)
	if old != "" {
		if _, err := tx.ExecContext(ctx, "DELETE FROM wallet_sessions WHERE token_digest = $1 AND site = $2", digest(old), site); err != nil {
			s.serverError(w, "replace wallet session", err)
			return
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO wallet_sessions (token_digest, user_id, expires_at, site)
		VALUES ($1, $2, $3, $4)`, digest(token), user.ID, time.Now().Add(walletTTL), site); err != nil {
		s.serverError(w, "store wallet session", err)
		return
	}
	if err := tx.Commit(); err != nil {
		s.serverError(w, "wallet commit", err)
		return
	}
	if old != "" && site == "trade" {
		s.notices.revoke(digest(old))
	}
	http.SetCookie(w, sessionCookie(cookie, cookiePath, token, int(walletTTL.Seconds()), origin.Scheme == "https", http.SameSiteStrictMode))
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) walletSession(w http.ResponseWriter, r *http.Request) (walletUser, bool) {
	var user walletUser
	cookie, _, site := walletSessionCookie(r)
	token := sessionToken(r, cookie)
	if token == "" {
		fail(w, http.StatusUnauthorized, "wallet_session_required")
		return user, false
	}
	err := s.db.QueryRowContext(r.Context(), `SELECT u.id, u.address, u.mode FROM wallet_sessions AS s
		JOIN wallet_users AS u ON s.user_id = u.id WHERE s.token_digest = $1 AND s.site = $2 AND s.expires_at > now()`,
		digest(token), site).Scan(&user.ID, &user.Address, &user.Mode)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusUnauthorized, "wallet_session_required")
		return user, false
	}
	if err != nil {
		s.serverError(w, "load wallet session", err)
		return user, false
	}
	return user, true
}

func (s *Server) walletInfo(w http.ResponseWriter, r *http.Request) {
	if user, ok := s.walletSession(w, r); ok {
		writeJSON(w, http.StatusOK, user)
	}
}

func (s *Server) walletLogout(w http.ResponseWriter, r *http.Request) {
	origin := s.tradeOrigin
	if isPartnerRequest(r) {
		origin = s.partnerOrigin
	}
	cookie, cookiePath, site := walletSessionCookie(r)
	if token := sessionToken(r, cookie); token != "" {
		if _, err := s.db.ExecContext(r.Context(), "DELETE FROM wallet_sessions WHERE token_digest = $1 AND site = $2", digest(token), site); err != nil {
			s.serverError(w, "wallet logout", err)
			return
		}
		if site == "trade" {
			s.notices.revoke(digest(token))
		}
	}
	http.SetCookie(w, sessionCookie(cookie, cookiePath, "", -1, origin.Scheme == "https", http.SameSiteStrictMode))
	w.WriteHeader(http.StatusNoContent)
}
