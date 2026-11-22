package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const staffCookie = "sprout_ops_staff"
const partnerStaffCookie = "sprout_partner_staff"
const flowCookie = "sprout_ops_flow"
const staffTTL = 8 * time.Hour

type OIDCConfig struct {
	Issuer       string
	ClientID     string
	ClientSecret string
	MFAACR       string
	Roles        map[string]string
}

type oidcClient struct {
	config   oauth2.Config
	verifier *oidc.IDTokenVerifier
	mfaACR   string
	scope    string
	roles    map[string]string
}

type Staff struct {
	Subject           string `json:"subject"`
	Name              string `json:"name"`
	Role              string `json:"role"`
	CSRFToken         string `json:"csrfToken"`
	CanInvite         bool   `json:"canInvite"`
	EventsSimulation  bool   `json:"eventsSimulation,omitempty"`
	EventsCashNetwork string `json:"eventsCashNetwork,omitempty"`
}

func approvedRole(role string) bool {
	return role == superadminRole || assignableStaffRole(role)
}

func newOIDC(ctx context.Context, cfg OIDCConfig, admin *url.URL) (*oidcClient, error) {
	if cfg.Issuer == "" && cfg.ClientID == "" && cfg.ClientSecret == "" && cfg.MFAACR == "" && len(cfg.Roles) == 0 {
		return nil, nil
	}
	if cfg.Issuer == "" || cfg.ClientID == "" || cfg.ClientSecret == "" || strings.TrimSpace(cfg.MFAACR) == "" || len(cfg.Roles) == 0 {
		return nil, errors.New("OIDC requires issuer, client ID, secret, MFA ACR and a role allowlist")
	}
	issuer, err := url.Parse(cfg.Issuer)
	if err != nil || issuer.Host == "" || issuer.User != nil || issuer.Query().Encode() != "" || issuer.Fragment != "" ||
		(issuer.Scheme != "https" && (admin.Scheme != "http" || !loopbackURL(issuer))) {
		return nil, errors.New("OIDC issuer requires HTTPS")
	}
	for subject, role := range cfg.Roles {
		if !validStaffSubject(subject) || strings.HasPrefix(subject, localStaffPrefix) || !approvedRole(role) {
			return nil, errors.New("OIDC allowlist contains an invalid subject or role")
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	provider, err := oidc.NewProvider(ctx, cfg.Issuer)
	if err != nil {
		return nil, errors.New("unable to discover OIDC provider")
	}
	endpoint := provider.Endpoint()
	for _, endpointURL := range []string{endpoint.AuthURL, endpoint.TokenURL} {
		u, err := url.Parse(endpointURL)
		if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "https" && (admin.Scheme != "http" || !loopbackURL(u))) {
			return nil, errors.New("OIDC endpoints require HTTPS")
		}
	}
	return &oidcClient{
		config: oauth2.Config{
			ClientID: cfg.ClientID, ClientSecret: cfg.ClientSecret,
			RedirectURL: admin.String() + "/admin-api/callback",
			Endpoint:    endpoint, Scopes: []string{oidc.ScopeOpenID, "profile"},
		},
		verifier: provider.Verifier(&oidc.Config{ClientID: cfg.ClientID}),
		mfaACR:   cfg.MFAACR,
		scope:    "oidc:" + digest(cfg.Issuer+"\x00"+cfg.ClientID+"\x00"+cfg.MFAACR),
		roles:    cfg.Roles,
	}, nil
}

func loopbackURL(u *url.URL) bool {
	switch u.Hostname() {
	case "127.0.0.1", "::1", "localhost":
		return u.Scheme == "http"
	default:
		return false
	}
}

func (s *Server) staffLogin(w http.ResponseWriter, r *http.Request) {
	if s.oidc == nil {
		fail(w, http.StatusServiceUnavailable, "staff_auth_unconfigured")
		return
	}
	values := make([]string, 3)
	for index := range values {
		value, err := randomHex(32)
		if err != nil {
			s.serverError(w, "OIDC entropy", err)
			return
		}
		values[index] = value
	}
	handle, state, nonce := values[0], values[1], values[2]
	verifier := oauth2.GenerateVerifier()
	if _, err := s.db.ExecContext(r.Context(), `INSERT INTO oidc_flows
		(handle_digest, state_digest, nonce, verifier, expires_at) VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
		digest(handle), digest(state), nonce, verifier); err != nil {
		s.serverError(w, "create OIDC flow", err)
		return
	}
	http.SetCookie(w, sessionCookie(flowCookie, "/admin-api", handle, 600, s.adminOrigin.Scheme == "https", http.SameSiteLaxMode))
	endpoint := s.oidc.config.AuthCodeURL(state, oidc.Nonce(nonce), oauth2.S256ChallengeOption(verifier),
		oauth2.SetAuthURLParam("acr_values", s.oidc.mfaACR),
		oauth2.SetAuthURLParam("max_age", "0"))
	http.Redirect(w, r, endpoint, http.StatusFound)
}

func (s *Server) staffCallback(w http.ResponseWriter, r *http.Request) {
	if s.oidc == nil {
		fail(w, http.StatusServiceUnavailable, "staff_auth_unconfigured")
		return
	}
	handle := sessionToken(r, flowCookie)
	state, code := r.URL.Query().Get("state"), r.URL.Query().Get("code")
	if handle == "" || len(state) != 64 || code == "" || len(code) > 4096 {
		staffLoginError(w, r, http.StatusUnauthorized, "invalid_login")
		return
	}
	var nonce, verifier string
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	err := s.db.QueryRowContext(ctx, `DELETE FROM oidc_flows WHERE handle_digest = $1
		AND state_digest = $2 AND expires_at > now() RETURNING nonce, verifier`, digest(handle), digest(state)).Scan(&nonce, &verifier)
	if errors.Is(err, sql.ErrNoRows) {
		staffLoginError(w, r, http.StatusUnauthorized, "invalid_login")
		return
	}
	if err != nil {
		s.serverError(w, "OIDC callback state", err)
		return
	}
	http.SetCookie(w, sessionCookie(flowCookie, "/admin-api", "", -1, s.adminOrigin.Scheme == "https", http.SameSiteLaxMode))
	tokens, err := s.oidc.config.Exchange(ctx, code, oauth2.VerifierOption(verifier))
	if err != nil {
		staffLoginError(w, r, http.StatusUnauthorized, "staff_login_failed")
		return
	}
	raw, ok := tokens.Extra("id_token").(string)
	if !ok {
		staffLoginError(w, r, http.StatusUnauthorized, "staff_login_failed")
		return
	}
	identity, err := s.oidc.verifier.Verify(ctx, raw)
	if err != nil || !secureEqual(identity.Nonce, nonce) {
		staffLoginError(w, r, http.StatusUnauthorized, "staff_login_failed")
		return
	}
	var claims struct {
		Name     string `json:"name"`
		ACR      string `json:"acr"`
		AZP      string `json:"azp"`
		AuthTime int64  `json:"auth_time"`
	}
	now := time.Now()
	if err := identity.Claims(&claims); err != nil || !secureEqual(claims.ACR, s.oidc.mfaACR) ||
		((claims.AZP != "" || len(identity.Audience) > 1) && claims.AZP != s.oidc.config.ClientID) ||
		claims.AuthTime < now.Add(-10*time.Minute).Unix() || claims.AuthTime > now.Add(time.Minute).Unix() ||
		!approvedRole(s.oidc.roles[identity.Subject]) {
		staffLoginError(w, r, http.StatusForbidden, "staff_mfa_or_role_required")
		return
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "staff transaction", err)
		return
	}
	defer tx.Rollback()
	// Serialize with role changes, including creation of an override for a
	// subject that previously existed only in the configured allowlist.
	if err := lockStaffSubject(ctx, tx, identity.Subject); err != nil {
		s.serverError(w, "lock OIDC staff role", err)
		return
	}
	role, err := s.resolveStaffRole(ctx, tx, identity.Subject)
	if err != nil {
		s.serverError(w, "load OIDC staff role", err)
		return
	}
	if !approvedRole(role) {
		staffLoginError(w, r, http.StatusForbidden, "staff_mfa_or_role_required")
		return
	}
	name := claims.Name
	if name == "" || len(name) > 160 {
		name = identity.Subject
	}
	secret, err := createStaffSession(ctx, tx, r, identity.Subject, name, s.oidc.scope)
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "staff session commit", err)
		return
	}
	s.setStaffSession(w, r, secret)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func staffLoginError(w http.ResponseWriter, r *http.Request, status int, code string) {
	if strings.Contains(r.Header.Get("Accept"), "text/html") {
		http.Redirect(w, r, "/?"+url.Values{"loginError": {code}}.Encode(), http.StatusSeeOther)
		return
	}
	fail(w, status, code)
}

func createStaffSession(ctx context.Context, tx *sql.Tx, r *http.Request, subject, name, scope string) (string, error) {
	token, err := randomHex(32)
	if err != nil {
		return "", err
	}
	csrf, err := randomHex(32)
	if err != nil {
		return "", err
	}
	cookie, _ := staffSessionCookie(r)
	if isPartnerRequest(r) {
		scope += ":partners"
	}
	if previous := sessionToken(r, cookie); previous != "" {
		if _, err := tx.ExecContext(ctx, "DELETE FROM staff_sessions WHERE token_digest = $1 AND auth_scope = $2", digest(previous), scope); err != nil {
			return "", err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO staff_sessions
		(token_digest, subject, display_name, csrf_token, expires_at, auth_scope)
		VALUES ($1, $2, $3, $4, $5, $6)`, digest(token), subject, name, csrf, time.Now().Add(staffTTL), scope); err != nil {
		return "", err
	}
	return token, audit(ctx, tx, subject, "login", "session", "")
}

func staffSessionCookie(r *http.Request) (name, path string) {
	if isPartnerRequest(r) {
		return partnerStaffCookie, "/partner-api/manage"
	}
	return staffCookie, "/admin-api"
}

func (s *Server) writeStaffSession(w http.ResponseWriter, r *http.Request, token string, age int) {
	origin := s.adminOrigin
	if isPartnerRequest(r) {
		origin = s.partnerOrigin
	}
	cookie, path := staffSessionCookie(r)
	http.SetCookie(w, sessionCookie(cookie, path, token, age, origin.Scheme == "https", http.SameSiteStrictMode))
}

func (s *Server) setStaffSession(w http.ResponseWriter, r *http.Request, token string) {
	s.writeStaffSession(w, r, token, int(staffTTL.Seconds()))
}

func (s *Server) staffSession(w http.ResponseWriter, r *http.Request) (Staff, bool) {
	var staff Staff
	cookie, _ := staffSessionCookie(r)
	secret := sessionToken(r, cookie)
	if (s.oidc == nil && s.localAuth == nil) || secret == "" {
		fail(w, http.StatusUnauthorized, "staff_session_required")
		return staff, false
	}
	var scope string
	var override sql.NullString
	err := s.db.QueryRowContext(r.Context(), `SELECT session.subject, display_name, csrf_token, session.auth_scope, roles.role
		FROM staff_sessions session LEFT JOIN staff_roles roles ON roles.subject = session.subject
			AND roles.auth_scope = CASE WHEN starts_with(session.subject, $2) THEN '' ELSE session.auth_scope END
		WHERE token_digest = $1 AND expires_at > now()`, digest(secret), localStaffPrefix).Scan(&staff.Subject, &staff.Name, &staff.CSRFToken, &scope, &override)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusUnauthorized, "staff_session_required")
		return staff, false
	}
	if err != nil {
		s.serverError(w, "load staff session", err)
		return staff, false
	}
	local := strings.HasPrefix(staff.Subject, localStaffPrefix)
	localScopeSuffix := ""
	if isPartnerRequest(r) {
		localScopeSuffix = ":partners"
	}
	if (local && (s.localAuth == nil || scope != s.localAuth.scope+localScopeSuffix)) ||
		(isPartnerRequest(r) && !local) ||
		(!local && (s.oidc == nil || scope != s.oidc.scope)) {
		fail(w, http.StatusUnauthorized, "staff_session_required")
		return staff, false
	}
	staff.Role = s.effectiveStaffRole(staff.Subject, override)
	if !approvedRole(staff.Role) {
		fail(w, http.StatusForbidden, "staff_role_required")
		return staff, false
	}
	if isPartnerRequest(r) && !s.canManagePartners(staff.Subject, staff.Role) {
		fail(w, http.StatusForbidden, "partner_staff_required")
		return staff, false
	}
	return staff, true
}

func (s *Server) staffInfo(w http.ResponseWriter, _ *http.Request, staff Staff) {
	staff.CanInvite = s.localAuth != nil && staff.Role == superadminRole
	staff.EventsSimulation = s.events != nil
	if s.realEvents != nil {
		staff.EventsCashNetwork = s.realEvents.Network()
	}
	writeJSON(w, http.StatusOK, staff)
}

func (s *Server) staffLogout(w http.ResponseWriter, r *http.Request, staff Staff) {
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "staff logout", err)
		return
	}
	defer tx.Rollback()
	cookie, _ := staffSessionCookie(r)
	_, err = tx.ExecContext(ctx, "DELETE FROM staff_sessions WHERE token_digest = $1", digest(sessionToken(r, cookie)))
	if err == nil {
		err = audit(ctx, tx, staff.Subject, "logout", "session", "")
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "staff logout", err)
		return
	}
	s.writeStaffSession(w, r, "", -1)
	w.WriteHeader(http.StatusNoContent)
}
