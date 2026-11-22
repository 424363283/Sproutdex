package ops

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	_ "github.com/lib/pq"
)

const (
	tradeURL = "http://127.0.0.1:5173"
	adminURL = "http://127.0.0.1:5174"
	secret   = "fixture-only-internal-secret-at-least-32-bytes"
)

func walletForTest(keyByte byte) (*secp256k1.PrivateKey, string) {
	key := secp256k1.PrivKeyFromBytes(bytes.Repeat([]byte{keyByte}, 32))
	return key, "0x" + hex.EncodeToString(keccak(key.PubKey().SerializeUncompressed()[1:])[12:])
}

func signMessage(key *secp256k1.PrivateKey, message string) string {
	compact := ecdsa.SignCompact(key, keccak([]byte("\x19Ethereum Signed Message:\n"+strconv.Itoa(len(message))+message)), false)
	return "0x" + hex.EncodeToString(append(append([]byte(nil), compact[1:]...), compact[0]))
}

func TestWalletSignatureUsesExactMessage(t *testing.T) {
	key, owner := walletForTest(1)
	message := "Sprout funding session"
	signature := signMessage(key, message)
	got, err := signedAddress(message, signature)
	if err != nil || got != owner {
		t.Fatalf("recovered %q, err %v", got, err)
	}
	got, _ = signedAddress(message+" tampered", signature)
	if got == owner {
		t.Fatal("a modified message recovered the owner")
	}
	if _, err := signedAddress(message, signature[:130]+"1f"); err == nil {
		t.Fatal("unexpected recovery code was accepted")
	}
}

func TestEmptyAndOverLimitFeeInputs(t *testing.T) {
	for _, value := range []string{"", "0", "101", "-1", "0.1", "\"10\""} {
		if _, valid := runtimeFee(json.RawMessage(value)); valid {
			t.Errorf("unexpectedly accepted %q", value)
		}
	}
	for _, value := range []string{"null", "10"} {
		if _, valid := runtimeFee(json.RawMessage(value)); !valid {
			t.Errorf("rejected valid value %q", value)
		}
	}
}

func emptyOpsTestDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("SPROUT_OPS_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("SPROUT_OPS_TEST_DATABASE_URL is required for the PostgreSQL integration test")
	}
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		t.Fatal("test database environment must be a PostgreSQL URL")
	}
	name, err := randomHex(12)
	if err != nil {
		t.Fatal(err)
	}
	name = "ops_test_" + name
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	if _, err := admin.Exec("CREATE SCHEMA " + name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = admin.Exec("DROP SCHEMA " + name + " CASCADE") })
	query := u.Query()
	query.Set("search_path", name)
	u.RawQuery = query.Encode()
	db, err := sql.Open("postgres", u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func testDB(t *testing.T) *sql.DB {
	t.Helper()
	db := emptyOpsTestDB(t)
	if err := Migrate(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	return db
}

type testRequest struct {
	cookie *http.Cookie
	csrf   string
	bearer string
}

func request(t *testing.T, h http.Handler, method, endpoint string, body any, session testRequest, want int) *httptest.ResponseRecorder {
	t.Helper()
	var encoded []byte
	if body != nil {
		var err error
		encoded, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	r := httptest.NewRequest(method, endpoint, bytes.NewReader(encoded))
	r.Header.Set("Origin", r.URL.Scheme+"://"+r.URL.Host)
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if session.cookie != nil {
		r.AddCookie(session.cookie)
	}
	if session.csrf != "" {
		r.Header.Set("X-CSRF-Token", session.csrf)
	}
	if session.bearer != "" {
		r.Header.Set("Authorization", "Bearer "+session.bearer)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got %d %s, want %d", method, endpoint, w.Code, w.Body, want)
	}
	return w
}

func parseData[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	var data T
	if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
		t.Fatal(err)
	}
	return data
}

func verifyTestWallet(t *testing.T, h http.Handler, keyByte byte, mode string) testRequest {
	t.Helper()
	key, owner := walletForTest(keyByte)
	challenge := parseData[map[string]string](t, request(t, h, "POST", tradeURL+"/v1/session/challenge",
		map[string]string{"address": owner, "mode": mode}, testRequest{}, 200))
	message := challenge["message"]
	if !strings.Contains(message, "URI: "+tradeURL) {
		t.Fatalf("wallet challenge lacks expected domain: %q", message)
	}
	wrongKey, _ := walletForTest(keyByte + 40)
	req := map[string]string{"message": message, "signature": signMessage(wrongKey, message)}
	request(t, h, "POST", tradeURL+"/v1/session/verify", req, testRequest{}, 401)
	req["signature"] = signMessage(key, message)
	valid := request(t, h, "POST", tradeURL+"/v1/session/verify", req, testRequest{}, 200)
	request(t, h, "POST", tradeURL+"/v1/session/verify", req, testRequest{}, 401)
	return testRequest{cookie: valid.Result().Cookies()[0]}
}

func testStaff(t *testing.T, s *Server, subject, role string) testRequest {
	t.Helper()
	token, err := randomHex(32)
	if err != nil {
		t.Fatal(err)
	}
	const csrf = "only-for-ops-integration-testing"
	if _, err := s.db.Exec(`INSERT INTO staff_sessions(token_digest,subject,display_name,csrf_token,expires_at)
		VALUES ($1,$2,$2,$3,now()+interval '1 hour')`, digest(token), subject, csrf); err != nil {
		t.Fatal(err)
	}
	s.oidc.roles[subject] = role
	return testRequest{cookie: &http.Cookie{Name: staffCookie, Value: token}, csrf: csrf}
}

func TestVerifiedTransfersAndOperatorApprovals(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	s, err := New(ctx, db, Config{TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	s.oidc = &oidcClient{roles: map[string]string{}}
	h := s.Handler()
	first := verifyTestWallet(t, h, 2, "mainnet")
	second := verifyTestWallet(t, h, 3, "mainnet")
	firstTestnet := verifyTestWallet(t, h, 2, "testnet")
	txHash := "0x" + strings.Repeat("ea", 32)
	transfer := transferInput{Direction: "deposit", SourceTxHash: txHash}
	item := parseData[Transfer](t, request(t, h, "POST", tradeURL+"/v1/funding/transfers", transfer, first, 201))
	duplicate := parseData[Transfer](t, request(t, h, "POST", tradeURL+"/v1/funding/transfers", transfer, first, 200))
	if duplicate.ID != item.ID {
		t.Fatal("duplicate registration did not return the existing row")
	}
	side := parseData[Transfer](t, request(t, h, "POST", tradeURL+"/v1/funding/transfers", transfer, second, 201))
	if side.ID == item.ID {
		t.Fatal("different wallets share the same record for a claimed transaction")
	}
	otherNetwork := parseData[page[Transfer]](t, request(t, h, "GET", tradeURL+"/v1/funding/transfers", nil, firstTestnet, 200))
	if len(otherNetwork.Items) != 0 {
		t.Fatal("testnet session could see mainnet records")
	}

	if err := s.checkTransfer(ctx, func(_ context.Context, job Transfer) (Observation, error) {
		if job.ID != item.ID {
			t.Fatalf("observer checked unexpected job: %s", job.ID)
		}
		return Observation{Status: "credited", Amount: "12", ReceivedAmount: "11.8", DestinationTxHash: txHash,
			Evidence: json.RawMessage(`{"messageNonce":"101"}`)}, nil
	}); err != nil {
		t.Fatal(err)
	}
	observed := parseData[page[Transfer]](t, request(t, h, "GET", tradeURL+"/v1/funding/transfers", nil, first, 200))
	if len(observed.Items) != 1 || observed.Items[0].ReceivedAmount != "11.8" || observed.Items[0].Status != "credited" {
		t.Fatal("wallet cannot see a verified observation")
	}
	if _, err := db.Exec(`UPDATE transfers SET next_check_at=now()-interval '30 seconds' WHERE id=$1`, item.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.checkTransfer(ctx, func(_ context.Context, job Transfer) (Observation, error) {
		if job.Status != "credited" || !json.Valid(job.Evidence) {
			t.Fatal("worker lost the credited observation or evidence")
		}
		return Observation{Status: "needs_review", Evidence: json.RawMessage(`{"reason":"reorg"}`)}, nil
	}); err != nil {
		t.Fatal(err)
	}

	op := testStaff(t, s, "owner-ops", "operator")
	approver := testStaff(t, s, "second-ops", "approver")
	support := testStaff(t, s, "support-ops", "support")
	request(t, h, "GET", adminURL+"/admin-api/funding-stats", nil, testRequest{}, 401)
	stats := parseData[struct {
		Queued, NeedsReview int
		OldestPendingAt     *time.Time
	}](t,
		request(t, h, "GET", adminURL+"/admin-api/funding-stats?mode=mainnet", nil, support, 200))
	if stats.Queued != 1 || stats.NeedsReview != 1 || stats.OldestPendingAt == nil {
		t.Fatalf("unexpected funding backlog: %+v", stats)
	}
	note := map[string]string{"text": "待核对"}
	request(t, h, "POST", adminURL+"/admin-api/transfers/"+item.ID+"/notes", note, testRequest{cookie: support.cookie}, 403)
	request(t, h, "POST", adminURL+"/admin-api/transfers/"+item.ID+"/notes", note, support, 201)
	details := parseData[Transfer](t, request(t, h, "GET", adminURL+"/admin-api/transfers/"+item.ID, nil, support, 200))
	if len(details.Notes) != 1 || details.Status != "needs_review" {
		t.Fatal("support view did not preserve observation and notes")
	}

	config := map[string]any{"mode": "mainnet", "depositEnabled": true, "announcement": "测试操作", "feeRateTenthsBps": 10}
	request(t, h, "POST", adminURL+"/admin-api/config", config, support, 403)
	draft := parseData[Revision](t, request(t, h, "POST", adminURL+"/admin-api/config", config, op, 201))
	competing := parseData[Revision](t, request(t, h, "POST", adminURL+"/admin-api/config", config, op, 201))
	internal := "http://127.0.0.1/internal/trading-config?mode=mainnet"
	request(t, h, "GET", internal, nil, testRequest{}, 401)
	request(t, h, "GET", internal, nil, testRequest{bearer: secret}, 404)
	publish := "/admin-api/config/" + draft.ID + "/publish"
	request(t, h, "POST", adminURL+publish, nil, op, 403)
	s.oidc.roles["owner-ops"] = "approver"
	request(t, h, "POST", adminURL+publish, nil, op, 403)
	s.oidc.roles["owner-ops"] = "operator"
	request(t, h, "POST", adminURL+publish, nil, approver, 200)
	request(t, h, "POST", adminURL+"/admin-api/config/"+competing.ID+"/publish", nil, approver, 409)
	request(t, h, "GET", internal, nil, testRequest{bearer: secret}, 200)
	paused := parseData[Revision](t, request(t, h, "POST", adminURL+"/admin-api/config/pause", map[string]string{"mode": "mainnet"}, op, 200))
	if paused.DepositEnabled || paused.FeeRateTenthsBps == nil || *paused.FeeRateTenthsBps != 10 {
		t.Fatal("emergency pause must preserve the fee and disable only deposits")
	}
	request(t, h, "GET", adminURL+"/admin-api/audit", nil, support, 200)
}

func TestAuditAndConfigDisplayStaffNames(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	s, err := New(ctx, db, Config{TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	s.oidc = &oidcClient{roles: map[string]string{}}
	viewer := testStaff(t, s, "audit-viewer", "support")
	h := s.Handler()

	const creator = "local:configuration-author"
	const approver = "local:configuration-reviewer"
	for _, identity := range []struct{ subject, username, name string }{
		{creator, "ops-lin", "运营 Lin"},
		{approver, "ops-reviewer", ""},
	} {
		if _, err := db.Exec("INSERT INTO staff_roles(subject, role) VALUES ($1, 'operator')", identity.subject); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO staff_credentials(subject,username,display_name,password_hash,totp_secret,last_counter)
			VALUES ($1,$2,$3,$4,$4,0)`, identity.subject, identity.username, identity.name, []byte{1}); err != nil {
			t.Fatal(err)
		}
	}
	if err := audit(ctx, db, creator, "create_config_draft", "config/1", "mainnet"); err != nil {
		t.Fatal(err)
	}
	if err := audit(ctx, db, "unknown-actor", "publish_config", "config/1", "mainnet"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO config_revisions(mode,revision,base_revision,status,deposit_enabled,announcement,created_by,approved_by)
		VALUES ('mainnet',1,0,'published',true,'',$1,$2)`, creator, approver); err != nil {
		t.Fatal(err)
	}

	for _, search := range []string{"LIN", "ops-lin", creator} {
		logs := parseData[page[auditEvent]](t, request(t, h, "GET", adminURL+"/admin-api/audit?q="+url.QueryEscape(search), nil, viewer, 200))
		if len(logs.Items) != 1 || logs.Items[0].Subject != creator || logs.Items[0].SubjectName != "运营 Lin" {
			t.Fatalf("unexpected audit match for %q: %+v", search, logs.Items)
		}
	}
	logs := parseData[page[auditEvent]](t, request(t, h, "GET", adminURL+"/admin-api/audit?q=config%2F1", nil, viewer, 200))
	if len(logs.Items) != 2 || logs.Items[0].Subject != "unknown-actor" || logs.Items[0].SubjectName != "" {
		t.Fatalf("unexpected audit history: %+v", logs.Items)
	}

	revisions := parseData[page[Revision]](t, request(t, h, "GET", adminURL+"/admin-api/config?mode=mainnet", nil, viewer, 200))
	if len(revisions.Items) != 1 {
		t.Fatalf("unexpected revisions: %+v", revisions.Items)
	}
	item := revisions.Items[0]
	if item.CreatedBy != creator || item.CreatedByName != "运营 Lin" || item.ApprovedBy != approver || item.ApprovedByName != "ops-reviewer" {
		t.Fatalf("unexpected revision identities: %+v", item)
	}
}

func TestOIDCSessionRequiresMFAAndBindsNonce(t *testing.T) {
	db := testDB(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	b64 := base64.RawURLEncoding
	var lock sync.RWMutex
	var issuer, nonce, challenge string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.RLock()
		issuer, nonce, challenge := issuer, nonce, challenge
		lock.RUnlock()
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			writeJSON(w, 200, map[string]any{
				"issuer": issuer, "authorization_endpoint": issuer + "/auth",
				"token_endpoint": issuer + "/token", "jwks_uri": issuer + "/keys",
				"id_token_signing_alg_values_supported": []string{"RS256"},
			})
		case "/keys":
			writeJSON(w, 200, map[string]any{"keys": []map[string]string{{
				"kty": "RSA", "kid": "fixture", "alg": "RS256", "use": "sig",
				"n": b64.EncodeToString(key.N.Bytes()), "e": b64.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
			}}})
		case "/token":
			if err := r.ParseForm(); err != nil {
				w.WriteHeader(400)
				return
			}
			hash := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			if b64.EncodeToString(hash[:]) != challenge || r.Form.Get("redirect_uri") != adminURL+"/admin-api/callback" {
				t.Error("wrong PKCE verifier or redirect URI")
				w.WriteHeader(400)
				return
			}
			acr, returnedNonce := "fixture-mfa", nonce
			authTime := time.Now()
			switch r.Form.Get("code") {
			case "without-mfa":
				acr = "password-only"
			case "without-nonce":
				returnedNonce = ""
			case "stale-authentication":
				authTime = authTime.Add(-time.Hour)
			}
			claims, _ := json.Marshal(map[string]any{"iss": issuer, "aud": "fixture-client", "sub": "fixture-oidc-subject",
				"exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix(), "auth_time": authTime.Unix(),
				"nonce": returnedNonce, "acr": acr, "name": "测试运营"})
			prefix := b64.EncodeToString([]byte(`{"alg":"RS256","kid":"fixture"}`)) + "." + b64.EncodeToString(claims)
			digest := sha256.Sum256([]byte(prefix))
			signed, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			writeJSON(w, 200, map[string]string{"id_token": prefix + "." + b64.EncodeToString(signed),
				"access_token": "fixture-access", "token_type": "Bearer"})
		default:
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()
	lock.Lock()
	issuer = provider.URL
	lock.Unlock()
	s, err := New(context.Background(), db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true,
		OIDC: OIDCConfig{Issuer: issuer, ClientID: "fixture-client", ClientSecret: "fixture-secret", MFAACR: "fixture-mfa",
			Roles: map[string]string{"fixture-oidc-subject": "support"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Handler()
	login := func(code string, want int) *httptest.ResponseRecorder {
		t.Helper()
		resp := request(t, h, "GET", adminURL+"/admin-api/login", nil, testRequest{}, 302)
		redirect, err := url.Parse(resp.Header().Get("Location"))
		if err != nil {
			t.Fatal(err)
		}
		params := redirect.Query()
		lock.Lock()
		nonce, challenge = params.Get("nonce"), params.Get("code_challenge")
		lock.Unlock()
		if nonce == "" || challenge == "" || params.Get("code_challenge_method") != "S256" ||
			params.Get("acr_values") != "fixture-mfa" || params.Get("max_age") != "0" {
			t.Fatalf("login parameters missing required controls: %v", params)
		}
		callback := adminURL + "/admin-api/callback?code=" + url.QueryEscape(code) + "&state=" + url.QueryEscape(params.Get("state"))
		flow := testRequest{cookie: resp.Result().Cookies()[0]}
		response := request(t, h, "GET", callback, nil, flow, want)
		request(t, h, "GET", callback, nil, flow, 401)
		return response
	}
	login("without-mfa", 403)
	login("without-nonce", 401)
	login("stale-authentication", 403)
	result := login("with-mfa", 303)
	for _, cookie := range result.Result().Cookies() {
		if cookie.Name != staffCookie {
			continue
		}
		session := parseData[Staff](t, request(t, h, "GET", adminURL+"/admin-api/session", nil, testRequest{cookie: cookie}, 200))
		if session.Role != "support" || session.Subject != "fixture-oidc-subject" || session.CSRFToken == "" {
			t.Fatal("OIDC role or CSRF binding incorrect")
		}
		return
	}
	t.Fatal("valid MFA login did not set the staff session")
}
