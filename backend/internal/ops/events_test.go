package ops

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vector-perps/backend/internal/events"
)

func TestEventRoutesScopeAndRulesAudit(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	cfg := Config{TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true}
	disabled, err := New(ctx, db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	request(t, disabled.Handler(), http.MethodGet, tradeURL+"/v1/events/markets", nil, testRequest{}, http.StatusNotFound)
	cfg.EventsSimulation = true
	server, err := New(ctx, db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	server.oidc = &oidcClient{roles: map[string]string{}}
	h := server.Handler()
	first := verifyTestWallet(t, h, 7, "testnet")
	second := verifyTestWallet(t, h, 8, "testnet")
	mainnet := verifyTestWallet(t, h, 7, "mainnet")
	_, firstAddress := walletForTest(7)
	_, secondAddress := walletForTest(8)

	call := func(session testRequest, wallet, origin, method, path string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, tradeURL+path, strings.NewReader("{}"))
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Sprout-Wallet", wallet)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Idempotency-Key", "wallet-credit")
		r.AddCookie(session.cookie)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d %s, want %d", method, path, w.Code, w.Body, want)
		}
		return w
	}
	const credit = "/v1/events/demo-credit"
	call(first, firstAddress, adminURL, http.MethodPost, credit, http.StatusForbidden)
	call(mainnet, firstAddress, tradeURL, http.MethodPost, credit, http.StatusForbidden)
	call(first, secondAddress, tradeURL, http.MethodPost, credit, http.StatusConflict)
	call(first, firstAddress, tradeURL, http.MethodPost, credit, http.StatusOK)
	const account = "/v1/events/account"
	call(second, firstAddress, tradeURL, http.MethodGet, account, http.StatusConflict)
	owner := parseData[events.Account](t, call(first, firstAddress, tradeURL, http.MethodGet, account, http.StatusOK))
	other := parseData[events.Account](t, call(second, secondAddress, tradeURL, http.MethodGet, account, http.StatusOK))
	if owner.Funding != "10000" || other.Funding != "0" || !owner.Credited || other.Credited {
		t.Fatalf("account scope owner=%+v, other=%+v", owner, other)
	}

	support := testStaff(t, server, "events-support", "support")
	operator := testStaff(t, server, "events-operator", "operator")
	state := parseData[events.AdminState](t, request(t, h, http.MethodGet, adminURL+"/admin-api/events/state", nil, support, http.StatusOK))
	if state.Revision != 1 || state.Reserve != "100000" || len(state.Markets) != 8 {
		t.Fatalf("initial event configuration %+v", state)
	}
	body := struct {
		BaseRevision int64 `json:"baseRevision"`
		events.Rules
	}{BaseRevision: state.Revision, Rules: state.Rules}
	body.Enabled = false
	request(t, h, http.MethodPost, adminURL+"/admin-api/events/rules", body, support, http.StatusForbidden)
	next := parseData[events.Policy](t, request(t, h, http.MethodPost, adminURL+"/admin-api/events/rules", body, operator, http.StatusOK))
	if next.Revision != 2 || next.Enabled {
		t.Fatalf("published rules %+v", next)
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM audit_events WHERE action='publish_event_rules' AND subject='events-operator'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("rules audit count=%d, %v", count, err)
	}
}
