package ops

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"vector-perps/backend/internal/events"
)

func TestPartnerSiteSeparatesWalletsAndStaff(t *testing.T) {
	const partnerURL = "http://127.0.0.1:5175"
	const operatorSubject = "local:channel-operator"
	const approverSubject = "local:channel-approver"
	const walletPath = "/partner-api/events/partners"
	const managerPath = "/partner-api/manage/events/partners"
	db := testDB(t)
	s, err := New(context.Background(), db, Config{
		AllowLoopbackHTTP: true, TradeOrigin: tradeURL, AdminOrigin: adminURL, PartnerOrigin: partnerURL,
		PartnerStaff: []string{operatorSubject, approverSubject}, StaffAuthKey: strings.Repeat("aa", 32),
		InternalToken: secret, EventsSimulation: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler()
	verified := func(keyByte byte) testRequest {
		t.Helper()
		key, owner := walletForTest(keyByte)
		challenge := parseData[map[string]string](t, request(t, h, http.MethodPost, partnerURL+"/partner-api/session/challenge",
			map[string]string{"address": owner, "mode": "testnet"}, testRequest{}, http.StatusOK))
		message := challenge["message"]
		if !strings.Contains(message, "URI: "+partnerURL) {
			t.Fatalf("partner challenge lacks its origin: %q", message)
		}
		body := map[string]string{"message": message, "signature": signMessage(key, message)}
		request(t, h, http.MethodPost, tradeURL+"/v1/session/verify", body, testRequest{}, http.StatusBadRequest)
		result := request(t, h, http.MethodPost, partnerURL+"/partner-api/session/verify", body, testRequest{}, http.StatusOK)
		cookie := result.Result().Cookies()[0]
		if cookie.Name != "sprout_partner_wallet" || cookie.Path != "/partner-api" || !cookie.HttpOnly {
			t.Fatal("partner wallet cookie is outside its session scope")
		}
		return testRequest{cookie: cookie}
	}
	staff := func(subject, role, suffix string) testRequest {
		t.Helper()
		token, err := randomHex(32)
		if err != nil {
			t.Fatal(err)
		}
		const csrf = "partner-ops-integration-csrf"
		if _, err := db.Exec("INSERT INTO staff_roles(subject,role) VALUES($1,$2) ON CONFLICT (subject) DO NOTHING", subject, role); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO staff_sessions(token_digest,subject,display_name,csrf_token,expires_at,auth_scope)
			VALUES ($1,$2,$2,$3,now()+interval '1 hour',$4)`, digest(token), subject, csrf, s.localAuth.scope+suffix); err != nil {
			t.Fatal(err)
		}
		return testRequest{cookie: &http.Cookie{Name: "sprout_partner_staff", Value: token}, csrf: csrf}
	}
	login := func(subject string, general testRequest, status int) testRequest {
		t.Helper()
		const password = "test-channel-operations-password"
		username := strings.TrimPrefix(subject, localStaffPrefix)
		hash, err := hashNewStaffPassword(password)
		if err != nil {
			t.Fatal(err)
		}
		encrypted, err := s.localAuth.encryptTOTP(subject)
		if err != nil {
			t.Fatal(err)
		}
		key, err := s.localAuth.decryptTOTP(subject, encrypted)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO staff_credentials(subject,username,display_name,password_hash,totp_secret,last_counter)
			VALUES ($1,$2,$2,$3,$4,0)`, subject, username, hash, encrypted); err != nil {
			t.Fatal(err)
		}
		loginURL := partnerURL + "/partner-api/manage/login"
		body := map[string]string{"username": username, "password": password, "code": "invalid"}
		request(t, h, http.MethodPost, loginURL, body, testRequest{}, http.StatusUnauthorized)
		body["code"] = totpAtCounter(key, time.Now().Unix()/30)
		response := request(t, h, http.MethodPost, loginURL, body, general, status)
		if status != http.StatusNoContent {
			return testRequest{}
		}
		cookie := requireStaffTestCookie(t, response, "sprout_partner_staff", false)
		if cookie.Path != "/partner-api/manage" {
			t.Fatal("partner staff cookie served outside the channel operations API")
		}
		auth := testRequest{cookie: cookie}
		account := parseData[Staff](t, request(t, h, http.MethodGet, partnerURL+"/partner-api/manage/session", nil, auth, http.StatusOK))
		auth.csrf = account.CSRFToken
		return auth
	}

	request(t, h, http.MethodGet, partnerURL+"/partner-api/config", nil, testRequest{}, http.StatusOK)
	request(t, h, http.MethodGet, adminURL+"/admin-api/events/partners", nil, testRequest{}, http.StatusNotFound)
	request(t, h, http.MethodGet, tradeURL+"/v1/events/partners", nil, testRequest{}, http.StatusNotFound)
	request(t, h, http.MethodGet, adminURL+managerPath, nil, testRequest{}, http.StatusForbidden)
	request(t, h, http.MethodGet, partnerURL+walletPath, nil, testRequest{}, http.StatusUnauthorized)
	partner := verified(11)
	visitor := verified(12)
	trader := verifyTestWallet(t, h, 11, "testnet")
	request(t, h, http.MethodGet, partnerURL+walletPath, nil, testRequest{cookie: &http.Cookie{Name: partner.cookie.Name, Value: trader.cookie.Value}}, http.StatusUnauthorized)
	request(t, h, http.MethodGet, tradeURL+"/v1/session", nil, testRequest{cookie: &http.Cookie{Name: trader.cookie.Name, Value: partner.cookie.Value}}, http.StatusUnauthorized)
	request(t, h, http.MethodGet, partnerURL+managerPath, nil, partner, http.StatusUnauthorized)

	_, address := walletForTest(11)
	_, customer := walletForTest(12)
	withWallet := func(address string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.Header.Set("X-Sprout-Wallet", address)
			h.ServeHTTP(w, r)
		})
	}
	request(t, withWallet(customer), http.MethodPost, partnerURL+walletPath+"/apply", map[string]string{}, partner, http.StatusConflict)
	request(t, withWallet(address), http.MethodPost, partnerURL+walletPath+"/apply", map[string]string{}, partner, http.StatusOK)
	state := parseData[events.PartnerState](t, request(t, withWallet(address), http.MethodGet, partnerURL+walletPath, nil, partner, http.StatusOK))
	if state.Partner == nil || state.Partner.Status != "pending" || state.Partner.Code != "" {
		t.Fatalf("pending partner response %+v", state)
	}

	path := partnerURL + managerPath + "/" + state.Partner.ID + "/review"
	operator := login(operatorSubject, staff(operatorSubject, "operator", ""), http.StatusNoContent)
	const unlistedSubject = "local:unlisted"
	unlisted := staff(unlistedSubject, "operator", ":partners")
	login(unlistedSubject, testRequest{}, http.StatusForbidden)
	general := staff(approverSubject, "approver", "")
	approver := login(approverSubject, general, http.StatusNoContent)
	request(t, h, http.MethodGet, partnerURL+managerPath, nil, operator, http.StatusOK)
	request(t, h, http.MethodGet, partnerURL+managerPath, nil, unlisted, http.StatusForbidden)
	request(t, h, http.MethodGet, partnerURL+managerPath, nil, general, http.StatusUnauthorized)
	request(t, h, http.MethodGet, adminURL+"/admin-api/session", nil, testRequest{cookie: &http.Cookie{Name: staffCookie, Value: approver.cookie.Value}}, http.StatusUnauthorized)
	body := map[string]string{"action": "approve"}
	request(t, h, http.MethodPost, path, body, operator, http.StatusForbidden)
	request(t, h, http.MethodPost, path, body, testRequest{cookie: approver.cookie}, http.StatusForbidden)
	request(t, h, http.MethodPost, path, body, approver, http.StatusOK)
	state = parseData[events.PartnerState](t, request(t, withWallet(address), http.MethodGet, partnerURL+walletPath, nil, partner, http.StatusOK))
	if state.Partner.Code == "" || state.Partner.Status != "active" {
		t.Fatalf("active partner response %+v", state)
	}
	request(t, withWallet(customer), http.MethodPost, partnerURL+walletPath+"/bind", map[string]string{"code": state.Partner.Code}, visitor, http.StatusOK)
	other := parseData[events.PartnerState](t, request(t, withWallet(customer), http.MethodGet, partnerURL+walletPath, nil, visitor, http.StatusOK))
	if other.Partner != nil || other.Referral == nil || len(other.Entries) != 0 {
		t.Fatalf("customer can read agent state: %+v", other)
	}
}
