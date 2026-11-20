package ops

import (
	"context"
	"encoding/base32"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestLocalSuperadminEnrollmentAndMFA(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	key := strings.Repeat("8a", 32)
	s, err := New(ctx, db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret,
		AllowLoopbackHTTP: true, StaffAuthKey: key,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler()
	methods := parseData[map[string]bool](t, request(t, h, "GET", adminURL+"/admin-api/auth-methods", nil, testRequest{}, 200))
	if !methods["local"] || methods["oidc"] {
		t.Fatalf("unexpected methods: %v", methods)
	}
	stale, err := BootstrapStaff(ctx, db, "other-root", key)
	if err != nil {
		t.Fatal(err)
	}
	invite, err := BootstrapStaff(ctx, db, "  Sprout.Root ", key)
	if err != nil {
		t.Fatal(err)
	}
	if !invite.ExpiresAt.After(time.Now()) {
		t.Fatal("bootstrap did not return a valid expiry")
	}
	startURL := adminURL + "/admin-api/enroll/start"
	finishURL := adminURL + "/admin-api/enroll/finish"
	request(t, h, "POST", startURL, map[string]string{"token": stale.Token}, testRequest{}, 400)
	data := map[string]string{"token": invite.Token}
	enrollment := parseData[staffEnrollment](t, request(t, h, "POST", startURL, data, testRequest{}, 200))
	again := parseData[staffEnrollment](t, request(t, h, "POST", startURL, data, testRequest{}, 200))
	if again != enrollment || enrollment.Username != "sprout.root" {
		t.Fatal("retry changed the authenticator or failed to normalize username")
	}
	uri, err := url.Parse(enrollment.URI)
	if err != nil || uri.Scheme != "otpauth" || uri.Host != "totp" || uri.Query().Get("secret") != enrollment.Secret {
		t.Fatal("invalid authenticator URI")
	}
	totpKey, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(enrollment.Secret)
	if err != nil || len(totpKey) != 20 {
		t.Fatal("invalid authenticator key")
	}

	const password = "test-staff-long-password"
	counter := time.Now().Unix() / 30
	code := totpAtCounter(totpKey, counter)
	finish := map[string]string{"token": invite.Token, "password": password, "code": "abcdef"}
	request(t, h, "POST", finishURL, finish, testRequest{}, 400)
	finish["code"] = code
	completed := request(t, h, "POST", finishURL, finish, testRequest{}, 204)
	enrolled := testRequest{cookie: requireStaffTestCookie(t, completed, staffCookie, false)}
	identity := parseData[Staff](t, request(t, h, "GET", adminURL+"/admin-api/session", nil, enrolled, 200))
	if identity.Role != superadminRole || identity.Name != enrollment.Username {
		t.Fatal("completed enrollment did not authenticate the verified administrator")
	}
	request(t, h, "POST", finishURL, finish, testRequest{}, 400)
	request(t, h, "POST", startURL, data, testRequest{}, 400)
	if _, err := BootstrapStaff(ctx, db, "next-root", key); !errors.Is(err, errStaffBootstrapped) {
		t.Fatalf("expected existing superadmin to block bootstrap, got %v", err)
	}

	loginURL := adminURL + "/admin-api/login"
	login := map[string]string{"username": "Sprout.Root", "password": password}
	request(t, h, "POST", loginURL, login, testRequest{}, 401)
	login["code"] = code
	request(t, h, "POST", loginURL, login, testRequest{}, 401)
	login["code"] = totpAtCounter(totpKey, counter+1)
	body, err := json.Marshal(login)
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() {
			r := httptest.NewRequest("POST", loginURL, strings.NewReader(string(body)))
			r.Header.Set("Origin", adminURL)
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			results <- w
		}()
	}
	var rootCookie *http.Cookie
	for range 2 {
		result := <-results
		switch result.Code {
		case http.StatusUnauthorized:
		case http.StatusNoContent:
			cookies := result.Result().Cookies()
			if rootCookie != nil || len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
				t.Fatal("expected exactly one MFA-verified, protected session")
			}
			rootCookie = cookies[0]
		default:
			t.Fatalf("unexpected concurrent login response %d %s", result.Code, result.Body)
		}
	}
	if rootCookie == nil {
		t.Fatal("valid password and authenticator did not authorize a session")
	}
	root := testRequest{cookie: rootCookie}
	staff := parseData[Staff](t, request(t, h, "GET", adminURL+"/admin-api/session", nil, root, 200))
	if staff.Role != superadminRole || staff.Name != "sprout.root" {
		t.Fatalf("unexpected staff identity %q %q", staff.Name, staff.Role)
	}
	root.csrf = staff.CSRFToken
	staffURL := adminURL + "/admin-api/staff/invitations"
	input := map[string]string{"username": "next-staff", "name": "Sprout Support", "role": superadminRole}
	request(t, h, "POST", staffURL, input, root, 400)
	input["role"] = "support"
	second := parseData[StaffInvitation](t, request(t, h, "POST", staffURL, input, root, 201))
	request(t, h, "POST", staffURL, input, root, 409)
	if _, err := db.Exec("UPDATE staff_invitations SET expires_at=now() WHERE token_digest=$1", digest(second.Token)); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", startURL, map[string]string{"token": second.Token}, testRequest{}, 400)
	request(t, h, "POST", staffURL, input, root, 201)
}

func requireStaffTestCookie(t *testing.T, response *httptest.ResponseRecorder, name string, secure bool) *http.Cookie {
	t.Helper()
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == name && cookie.MaxAge > 0 {
			if len(cookie.Value) != 64 || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Secure != secure {
				t.Fatalf("cookie %q is not protected as expected", name)
			}
			return cookie
		}
	}
	t.Fatalf("missing active cookie %q", name)
	return nil
}

func expectStaffLoginError(t *testing.T, response *httptest.ResponseRecorder, code string) {
	t.Helper()
	if got := parseData[map[string]string](t, response)["error"]; got != code {
		t.Fatalf("unexpected error %q, want %q", got, code)
	}
}

func TestLocalStaffPasswordChallengeAndTOTP(t *testing.T) {
	db := testDB(t)
	const (
		origin   = "https://admin.example.test"
		username = "existing-operator"
		password = "staff-test-password"
		subject  = "local:test-operator"
	)
	s, err := New(context.Background(), db, Config{
		TradeOrigin: tradeURL, AdminOrigin: origin, InternalToken: secret,
		AllowLoopbackHTTP: true, StaffAuthKey: strings.Repeat("79", 32),
	})
	if err != nil {
		t.Fatal(err)
	}
	passwordHash, err := hashNewStaffPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	encrypted, err := s.localAuth.encryptTOTP(subject)
	if err != nil {
		t.Fatal(err)
	}
	totpKey, err := s.localAuth.decryptTOTP(subject, encrypted)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO staff_roles(subject,role) VALUES($1,'operator')", subject); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO staff_credentials(subject,username,display_name,password_hash,totp_secret,last_counter)
		VALUES($1,$2,$2,$3,$4,0)`, subject, username, passwordHash, encrypted); err != nil {
		t.Fatal(err)
	}

	h := s.Handler()
	passwordURL := origin + "/admin-api/login/password"
	totpURL := origin + "/admin-api/login/totp"
	sessionURL := origin + "/admin-api/session"
	newChallenge := func() (testRequest, string) {
		t.Helper()
		fields := map[string]string{"username": username, "password": password}
		response := request(t, h, "POST", passwordURL, fields, testRequest{}, http.StatusOK)
		for _, cookie := range response.Result().Cookies() {
			if cookie.Name == staffCookie && cookie.MaxAge >= 0 {
				t.Fatal("password alone set an authenticated session")
			}
		}
		cookie := requireStaffTestCookie(t, response, staffMFACookie, true)
		challengeID := parseData[struct {
			ID string `json:"challengeId"`
		}](t, response).ID
		if challengeID == "" || challengeID == cookie.Value {
			t.Fatal("password step did not issue a separate browser challenge ID")
		}
		return testRequest{cookie: cookie}, challengeID
	}
	verify := func(challenge testRequest, challengeID, code string, status int) *httptest.ResponseRecorder {
		t.Helper()
		fields := map[string]string{"code": code}
		if challengeID != "" {
			fields["challengeId"] = challengeID
		}
		return request(t, h, "POST", totpURL, fields, challenge, status)
	}
	incorrect := request(t, h, "POST", passwordURL, map[string]string{"username": username, "password": "wrong"}, testRequest{}, 401)
	expectStaffLoginError(t, incorrect, "invalid_credentials")
	for _, cookie := range incorrect.Result().Cookies() {
		if cookie.MaxAge >= 0 {
			t.Fatal("wrong password set a live cookie")
		}
	}
	challenge, previousID := newChallenge()
	request(t, h, "GET", sessionURL, nil, challenge, 401)
	expectStaffLoginError(t, verify(testRequest{}, previousID, "000000", 401), "login_challenge_expired")
	if _, err := db.Exec("UPDATE staff_login_challenges SET expires_at=now()-interval '1 second' WHERE token_digest=$1", digest(challenge.cookie.Value)); err != nil {
		t.Fatal(err)
	}
	expectStaffLoginError(t, verify(challenge, previousID, "000000", 401), "login_challenge_expired")

	challenge, challengeID := newChallenge()
	counter := time.Now().Unix() / 30
	code := totpAtCounter(totpKey, counter)
	for _, staleID := range []string{previousID, ""} {
		response := verify(challenge, staleID, code, 401)
		expectStaffLoginError(t, response, "login_challenge_expired")
		for _, cookie := range response.Result().Cookies() {
			if cookie.Name == staffMFACookie {
				t.Fatal("a request from the wrong tab changed the live challenge cookie")
			}
		}
	}
	possibleCodes := make(map[string]bool)
	for candidate := counter - 2; candidate <= counter+2; candidate++ {
		possibleCodes[totpAtCounter(totpKey, candidate)] = true
	}
	for guess := 0; ; guess++ {
		wrongCode := fmt.Sprintf("%06d", guess)
		if !possibleCodes[wrongCode] {
			expectStaffLoginError(t, verify(challenge, challengeID, wrongCode, 401), "invalid_code")
			break
		}
	}
	challengeBody, err := json.Marshal(map[string]string{"code": code, "challengeId": challengeID})
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() {
			r := httptest.NewRequest("POST", totpURL, strings.NewReader(string(challengeBody)))
			r.Header.Set("Origin", origin)
			r.Header.Set("Content-Type", "application/json")
			r.AddCookie(challenge.cookie)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			results <- w
		}()
	}
	var session *http.Cookie
	for range 2 {
		result := <-results
		switch result.Code {
		case http.StatusNoContent:
			if session != nil {
				t.Fatal("challenge created two sessions under concurrent verification")
			}
			session = requireStaffTestCookie(t, result, staffCookie, true)
		case http.StatusUnauthorized:
			expectStaffLoginError(t, result, "login_challenge_expired")
		default:
			t.Fatalf("unexpected concurrent response %d %s", result.Code, result.Body)
		}
	}
	if session == nil {
		t.Fatal("verified challenge did not authenticate a session")
	}
	staff := parseData[Staff](t, request(t, h, "GET", sessionURL, nil, testRequest{cookie: session}, 200))
	if staff.Subject != subject || staff.Role != "operator" {
		t.Fatalf("unexpected authenticated account %q %q", staff.Subject, staff.Role)
	}
	challenge, challengeID = newChallenge()
	expectStaffLoginError(t, verify(challenge, challengeID, code, 401), "code_already_used")
}

func TestEnrollmentRequiresAdminOriginAndLimitsAttempts(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	key := strings.Repeat("a1", 32)
	s, err := New(ctx, db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret,
		AllowLoopbackHTTP: true, StaffAuthKey: key,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler()
	startURL := adminURL + "/admin-api/enroll/start"
	token := strings.Repeat("1", 64)
	r := httptest.NewRequest("POST", startURL, strings.NewReader(`{"token":"`+token+`"}`))
	r.Header.Set("Origin", tradeURL)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("unexpected cross-origin response %d", w.Code)
	}
	for range 8 {
		request(t, h, "POST", startURL, map[string]string{"token": token}, testRequest{}, 400)
	}
	request(t, h, "POST", startURL, map[string]string{"token": token}, testRequest{}, 429)
}
