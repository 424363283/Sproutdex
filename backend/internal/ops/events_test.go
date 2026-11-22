package ops

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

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
	mainnet := verifyTestWallet(t, h, 7, "mainnet")
	first := verifyTestWallet(t, h, 7, "testnet")
	second := verifyTestWallet(t, h, 8, "testnet")
	_, firstAddress := walletForTest(7)
	_, secondAddress := walletForTest(8)

	call := func(session testRequest, wallet, origin, method, path, key string, want int, payload ...string) *httptest.ResponseRecorder {
		t.Helper()
		body := "{}"
		if len(payload) > 0 {
			body = payload[0]
		}
		r := httptest.NewRequest(method, tradeURL+path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("X-Sprout-Wallet", wallet)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Idempotency-Key", key)
		r.AddCookie(session.cookie)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d %s, want %d", method, path, w.Code, w.Body, want)
		}
		return w
	}
	const credit = "/v1/events/demo-credit"
	const account = "/v1/events/account"
	const creditKey = "wallet-credit"
	var legacyUser int64
	if err := db.QueryRow("SELECT id FROM wallet_users WHERE address=$1 AND mode='testnet'", firstAddress).Scan(&legacyUser); err != nil {
		t.Fatal(err)
	}
	legacyCredit, err := server.events.Credit(ctx, legacyUser, creditKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.events.Transfer(ctx, legacyUser, "wallet-transfer", "to_event", "100"); err != nil {
		t.Fatal(err)
	}
	call(first, firstAddress, adminURL, http.MethodPost, credit, creditKey, http.StatusForbidden)
	call(mainnet, secondAddress, tradeURL, http.MethodPost, credit, creditKey, http.StatusConflict)
	call(second, firstAddress, tradeURL, http.MethodGet, account, "", http.StatusConflict)
	mainnetCredit := parseData[events.Receipt](t, call(mainnet, firstAddress, tradeURL, http.MethodPost, credit, creditKey, http.StatusOK))
	if mainnetCredit != legacyCredit {
		t.Fatalf("mainnet retry should resolve the legacy credit: %+v", mainnetCredit)
	}
	call(mainnet, firstAddress, tradeURL, http.MethodPost, credit, "new-credit-key", http.StatusConflict)
	owner := parseData[events.Account](t, call(mainnet, firstAddress, tradeURL, http.MethodGet, account, "", http.StatusOK))
	testnetOwner := parseData[events.Account](t, call(first, firstAddress, tradeURL, http.MethodGet, account, "", http.StatusOK))
	other := parseData[events.Account](t, call(second, secondAddress, tradeURL, http.MethodGet, account, "", http.StatusOK))
	if !reflect.DeepEqual(owner, testnetOwner) || owner.Funding != "9900" || owner.Event != "100" || !owner.Credited || other.Funding != "0" || other.Credited {
		t.Fatalf("account scope owner=%+v, other=%+v", owner, other)
	}

	if _, err := db.Exec(`WITH feed AS (INSERT INTO event_feeds DEFAULT VALUES RETURNING id),
		price AS (INSERT INTO event_prices(feed_id,symbol,price) SELECT id,'BTC',60000 FROM feed RETURNING id)
		INSERT INTO event_orders(user_id,revision,symbol,direction,stake,profit,profit_bps,entry_sample,
			accepted_at,expires_at,next_attempt_at,outcome,settled_at,payout)
		SELECT u.id,1,'BTC','up',10000000,8500000,8500,p.id,now()-interval '5 minutes',now(),now(),
			e.outcome,CASE WHEN e.outcome IS NOT NULL THEN now() END,e.payout
		FROM price p CROSS JOIN (VALUES
			($1::text,'win',18500000),($1,'loss',0),($1,NULL,NULL),($2::text,'win',18500000)
		) AS e(address,outcome,payout) JOIN wallet_users u ON u.address=e.address AND u.mode='testnet'`, firstAddress, secondAddress); err != nil {
		t.Fatal(err)
	}
	const ordersPath = "/v1/events/orders"
	order := parseData[events.OrderRequest](t, call(first, firstAddress, tradeURL, http.MethodPost, ordersPath, "queued-wallet-order",
		http.StatusOK, `{"symbol":"BTC","seconds":300,"direction":"up","amount":"5","revision":1}`))
	if order.Status != "pending" || order.RequestID == "" || order.OrderID != "" {
		t.Fatalf("order should await execution: %+v", order)
	}
	statusPath := ordersPath + "/requests/" + order.RequestID
	status := parseData[events.OrderRequest](t, call(mainnet, firstAddress, tradeURL, http.MethodGet, statusPath, "", http.StatusOK))
	if status != order {
		t.Fatalf("order status differs from its submission: %+v", status)
	}
	call(second, secondAddress, tradeURL, http.MethodGet, statusPath, "", http.StatusNotFound)
	summary := account + "/summary"
	request(t, h, http.MethodGet, tradeURL+summary, nil, testRequest{}, http.StatusUnauthorized)
	call(second, firstAddress, tradeURL, http.MethodGet, summary, "", http.StatusConflict)
	walletTotals := parseData[events.OrderTotals](t, call(mainnet, firstAddress, tradeURL, http.MethodGet, summary, "", http.StatusOK))
	legacyTotals := parseData[events.OrderTotals](t, call(first, firstAddress, tradeURL, http.MethodGet, summary, "", http.StatusOK))
	otherTotals := parseData[events.OrderTotals](t, call(second, secondAddress, tradeURL, http.MethodGet, summary, "", http.StatusOK))
	if walletTotals != legacyTotals || walletTotals.Orders != 3 || walletTotals.Wins != 1 || walletTotals.Losses != 1 ||
		walletTotals.Open != 1 || walletTotals.Net != "-1.5" || otherTotals.Orders != 1 || otherTotals.Net != "8.5" {
		t.Fatalf("personal event totals owner=%+v, legacy=%+v, other=%+v", walletTotals, legacyTotals, otherTotals)
	}

	newMainnet := verifyTestWallet(t, h, 9, "mainnet")
	_, newAddress := walletForTest(9)
	call(newMainnet, newAddress, tradeURL, http.MethodPost, credit, creditKey, http.StatusOK)
	laterTestnet := verifyTestWallet(t, h, 9, "testnet")
	newWallet := parseData[events.Account](t, call(laterTestnet, newAddress, tradeURL, http.MethodGet, account, "", http.StatusOK))
	if !newWallet.Credited || newWallet.Funding != "10000" {
		t.Fatalf("network registration changed the simulation wallet: %+v", newWallet)
	}

	support := testStaff(t, server, "events-support", "support")
	operator := testStaff(t, server, "events-operator", "operator")
	state := parseData[events.AdminState](t, request(t, h, http.MethodGet, adminURL+"/admin-api/events/state", nil, support, http.StatusOK))
	if state.Revision != 1 || state.Reserve != "100000" || len(state.Markets) != 10 ||
		state.MaxOpenBySymbol["BTC"] != 16 || state.MaxOpenBySymbol["ETH"] != 9 ||
		state.Payouts[300].MaxBps != 8200 || state.Payouts[300].DefaultBps["BTC"] != 8180 || state.Payouts[3600].MaxBps != 8500 {
		t.Fatalf("initial event configuration %+v", state)
	}
	body := struct {
		BaseRevision int64 `json:"baseRevision"`
		events.Rules
	}{BaseRevision: state.Revision, Rules: state.Rules}
	body.Enabled = false
	request(t, h, http.MethodPost, adminURL+"/admin-api/events/rules", body, support, http.StatusForbidden)
	body.Markets[0].UpProfitBps = 8201
	request(t, h, http.MethodPost, adminURL+"/admin-api/events/rules", body, operator, http.StatusBadRequest)
	body.Markets[0].UpProfitBps = 0
	next := parseData[events.Policy](t, request(t, h, http.MethodPost, adminURL+"/admin-api/events/rules", body, operator, http.StatusOK))
	if next.Revision != 2 || next.Enabled {
		t.Fatalf("published rules %+v", next)
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM audit_events WHERE action='publish_event_rules' AND subject='events-operator'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("rules audit count=%d, %v", count, err)
	}
}

func TestEventRiskRoutesScopeAndAudit(t *testing.T) {
	db := testDB(t)
	server, err := New(context.Background(), db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true, EventsSimulation: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	server.oidc = &oidcClient{roles: map[string]string{}}
	support := testStaff(t, server, "risk-support", "support")
	operator := testStaff(t, server, "risk-operator", "operator")
	h := server.Handler()
	const base = adminURL + "/admin-api/events/risk"
	const address = "0x1111111111111111111111111111111111111111"

	request(t, h, http.MethodGet, base+"/settings", nil, testRequest{}, http.StatusUnauthorized)
	initial := parseData[events.RiskPolicy](t, request(t, h, http.MethodGet, base+"/settings", nil, support, http.StatusOK))
	if initial.WindowSeconds != 900 || initial.RestrictedAmount != "2" || initial.RestrictedOpen != 1 ||
		initial.RestrictionSeconds != 1800 || initial.RepeatAction != "pause" || initial.StakeLimit != "0" {
		t.Fatalf("risk settings must include complete defaults: %+v", initial)
	}
	request(t, h, http.MethodGet, base+"/exposure", nil, testRequest{}, http.StatusUnauthorized)
	limits := parseData[[]events.ExposureLimit](t, request(t, h, http.MethodGet, base+"/exposure", nil, support, http.StatusOK))
	if limits == nil || len(limits) != 0 {
		t.Fatalf("expected an empty exposure list: %+v", limits)
	}
	exposure := events.ExposureLimit{Symbol: "BTC", Seconds: 300, Direction: "up", BucketSeconds: 300, MaxProfit: "25"}
	request(t, h, http.MethodPost, base+"/exposure", exposure, support, http.StatusForbidden)
	request(t, h, http.MethodPost, base+"/exposure", exposure, operator, http.StatusNoContent)
	limits = parseData[[]events.ExposureLimit](t, request(t, h, http.MethodGet, base+"/exposure", nil, support, http.StatusOK))
	if len(limits) != 1 || limits[0].ID == 0 || limits[0].MaxProfit != exposure.MaxProfit || limits[0].BucketSeconds != 300 {
		t.Fatalf("expected the saved exposure rule: %+v", limits)
	}
	request(t, h, http.MethodGet, base+"/exposure/hits", nil, support, http.StatusOK)
	body := map[string]any{"baseRevision": initial.Revision, "enabled": true, "winLimit": 2, "profitLimit": "0.000000"}
	request(t, h, http.MethodPost, base+"/settings", body, support, http.StatusForbidden)
	request(t, h, http.MethodPost, base+"/settings", body, testRequest{cookie: operator.cookie}, http.StatusForbidden)
	published := parseData[events.RiskPolicy](t, request(t, h, http.MethodPost, base+"/settings", body, operator, http.StatusOK))
	if !published.Enabled || published.Revision != initial.Revision+1 || published.WinLimit != 2 || published.ProfitLimit != "0" {
		t.Fatalf("risk rules %+v", published)
	}
	request(t, h, http.MethodPost, base+"/settings", body, operator, http.StatusConflict)
	var id string
	if err := db.QueryRow(`WITH wallet AS (INSERT INTO wallet_users(mode,address) VALUES ('mainnet',$1) RETURNING id)
		INSERT INTO event_risk_flags (user_id,win_streak,net_profit,win_limit,profit_limit)
		SELECT id,2,8500000,2,0 FROM wallet RETURNING id::text`, address).Scan(&id); err != nil {
		t.Fatal(err)
	}
	path := base + "/flags"
	flags := parseData[events.Page[events.RiskFlag]](t, request(t, h, http.MethodGet, path+"?q="+address+"&status=active", nil, support, http.StatusOK))
	if len(flags.Items) != 1 || flags.Items[0].ID != id || !flags.Items[0].WinTriggered || flags.Items[0].ReleasedAt != nil {
		t.Fatalf("active flags %+v", flags)
	}
	release := path + "/" + id + "/release"
	request(t, h, http.MethodPost, release, nil, support, http.StatusForbidden)
	request(t, h, http.MethodPost, release, nil, operator, http.StatusNoContent)
	request(t, h, http.MethodPost, release, nil, operator, http.StatusConflict)
	flags = parseData[events.Page[events.RiskFlag]](t, request(t, h, http.MethodGet, path+"?status=released", nil, support, http.StatusOK))
	if len(flags.Items) != 1 || flags.Items[0].ReleasedAt == nil {
		t.Fatalf("released flags %+v", flags)
	}
	var count int
	if err := db.QueryRow(`SELECT count(DISTINCT action) FROM audit_events WHERE subject='risk-operator'
		AND action IN ('publish_event_risk','release_event_risk')`).Scan(&count); err != nil || count != 2 {
		t.Fatalf("risk audit count=%d, %v", count, err)
	}
}

func TestEventOrderCalendarRanges(t *testing.T) {
	now := time.Date(2026, 11, 21, 18, 0, 0, 0, time.UTC)
	for _, tc := range []struct{ period, date, from, until string }{
		{"day", "", "2026-11-22", "2026-11-23"},
		{"week", "2026-11-22", "2026-11-16", "2026-11-23"},
		{"week", "2026-11-23", "2026-11-23", "2026-11-30"},
		{"month", "2028-02-29", "2028-02-01", "2028-03-01"},
	} {
		from, until, ok := eventOrderRange(tc.period, tc.date, now)
		if !ok || from.Format(time.DateOnly) != tc.from || until.Format(time.DateOnly) != tc.until || from.Hour() != 0 || until.Hour() != 0 {
			t.Fatalf("%s %q returned %v – %v, valid=%v", tc.period, tc.date, from, until, ok)
		}
	}
}

func TestEventOrderReportsMatchWalletAndPeriod(t *testing.T) {
	db := testDB(t)
	server, err := New(context.Background(), db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true, EventsSimulation: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	server.oidc = &oidcClient{roles: map[string]string{}}
	staff := testStaff(t, server, "events-report-support", "support")
	h := server.Handler()
	const alice = "0x1111111111111111111111111111111111111111"
	const bob = "0x2222222222222222222222222222222222222222"
	if _, err := db.Exec(`INSERT INTO wallet_users (mode,address) VALUES ('testnet',$1), ('mainnet',$1), ('testnet',$2)`, alice, bob); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`WITH feed AS (INSERT INTO event_feeds DEFAULT VALUES RETURNING id),
		quote AS (INSERT INTO event_prices(feed_id,symbol,price) SELECT id,'BTC',60000 FROM feed RETURNING id)
		INSERT INTO event_orders(user_id,revision,symbol,direction,stake,profit,profit_bps,entry_sample,
			accepted_at,expires_at,next_attempt_at,outcome,settled_at,payout)
		SELECT u.id,1,'BTC','up',e.stake,0,8500,q.id,e.accepted,e.accepted+interval '5 minutes',
			e.accepted+interval '5 minutes',e.outcome,CASE WHEN e.outcome IS NOT NULL THEN e.accepted+interval '5 minutes' END,e.payout
		FROM quote q CROSS JOIN (VALUES
			('testnet',1,'2026-11-21 00:00+08'::timestamptz,10000000,'win',18500000),
			('mainnet',1,'2026-11-21 22:00+08'::timestamptz,5000000,NULL,NULL),
			('testnet',2,'2026-11-21 12:00+08'::timestamptz,7000000,'loss',0),
			('testnet',2,'2026-11-22 00:00+08'::timestamptz,4000000,'tie',4000000),
			('testnet',1,'2026-11-17 10:00+08'::timestamptz,4000000,'void',4000000),
			('testnet',1,'2026-10-31 23:59+08'::timestamptz,3000000,'loss',0)
		) AS e(mode,wallet,accepted,stake,outcome,payout) JOIN wallet_users u
		ON u.mode=e.mode AND u.address=CASE WHEN e.wallet=1 THEN $1 ELSE $2 END`, alice, bob); err != nil {
		t.Fatal(err)
	}
	const base = adminURL + "/admin-api/events/orders"
	const day = "?period=day&date=2026-11-21"
	request(t, h, http.MethodGet, base+"/summary"+day, nil, testRequest{}, http.StatusUnauthorized)
	request(t, h, http.MethodGet, base+"/summary?period=day&date=2026-02-30", nil, staff, http.StatusBadRequest)
	request(t, h, http.MethodGet, base+"/wallets"+day+"&cursor=1", nil, staff, http.StatusBadRequest)
	request(t, h, http.MethodGet, base+"?period=year", nil, staff, http.StatusBadRequest)

	summary := parseData[events.OrderSummary](t, request(t, h, http.MethodGet, base+"/summary"+day, nil, staff, http.StatusOK))
	if summary.From != "2026-11-21" || summary.Through != summary.From || summary.Wallets != 2 ||
		summary.OrderTotals != (events.OrderTotals{Orders: 3, Open: 1, Wins: 1, Losses: 1, Staked: "22", Net: "1.5"}) {
		t.Fatalf("day summary %+v", summary)
	}
	wallet := parseData[events.OrderSummary](t, request(t, h, http.MethodGet, base+"/summary"+day+"&q="+alice, nil, staff, http.StatusOK))
	if wallet.Wallets != 1 || wallet.OrderTotals != (events.OrderTotals{Orders: 2, Open: 1, Wins: 1, Staked: "15", Net: "8.5"}) {
		t.Fatalf("wallet summary %+v", wallet)
	}
	list := parseData[events.Page[events.Order]](t, request(t, h, http.MethodGet, base+day+"&q="+alice+"&status=closed", nil, staff, http.StatusOK))
	if len(list.Items) != 1 || list.Items[0].Address != alice || list.Items[0].Outcome != "win" {
		t.Fatalf("filtered wallet orders %+v", list)
	}
	byWallet := parseData[events.Page[events.OrderWalletTotals]](t, request(t, h, http.MethodGet, base+"/wallets"+day, nil, staff, http.StatusOK))
	if len(byWallet.Items) != 2 || byWallet.Items[0].Address != alice || byWallet.Items[0].OrderTotals != wallet.OrderTotals || byWallet.Items[1].Net != "-7" {
		t.Fatalf("grouped report %+v", byWallet)
	}
	after := parseData[events.Page[events.OrderWalletTotals]](t, request(t, h, http.MethodGet, base+"/wallets"+day+"&cursor="+alice, nil, staff, http.StatusOK))
	if len(after.Items) != 1 || after.Items[0].Address != bob {
		t.Fatalf("wallet cursor %+v", after)
	}
	month := parseData[events.OrderSummary](t, request(t, h, http.MethodGet, base+"/summary?period=month&date=2026-11-30", nil, staff, http.StatusOK))
	if month.From != "2026-11-01" || month.Through != "2026-11-30" || month.Orders != 5 || month.Ties != 1 || month.Voids != 1 {
		t.Fatalf("month summary %+v", month)
	}

	request(t, h, http.MethodGet, base+"/platform-pnl", nil, testRequest{}, http.StatusUnauthorized)
	report := parseData[events.PlatformPnL](t, request(t, h, http.MethodGet, base+"/platform-pnl", nil, staff, http.StatusOK))
	if len(report.Days) != 30 || report.Net != report.Days[29].Cumulative {
		t.Fatalf("platform endpoint %+v", report)
	}
	ctx := context.Background()
	report, err = server.events.PlatformPnL(ctx, time.Date(2026, 12, 1, 8, 0, 0, 0, eventReportZone))
	if err != nil || report.Net != "1.5" || report.SettledOrders != 5 || len(report.Days) != 30 ||
		report.Days[0] != (events.PlatformPnLDay{Date: "2026-11-02", Net: "0", Cumulative: "3"}) ||
		report.Days[19] != (events.PlatformPnLDay{Date: "2026-11-21", Net: "-1.5", Cumulative: "1.5"}) {
		t.Fatalf("platform net, including older settlements: %+v, %v", report, err)
	}
	earliest, err := server.events.PlatformPnL(ctx, time.Date(2026, 11, 1, 1, 0, 0, 0, eventReportZone))
	if err != nil || earliest.Net != "3" || earliest.SettledOrders != 1 || len(earliest.Days) != 30 || earliest.Days[29].Net != "3" {
		t.Fatalf("settlement after midnight should count on Nov 1: %+v, %v", earliest, err)
	}
	loss, err := server.events.PlatformPnL(ctx, time.Date(2026, 11, 21, 12, 4, 0, 0, eventReportZone))
	if err != nil || loss.Net != "-5.5" || loss.SettledOrders != 3 {
		t.Fatalf("as-of report should exclude future and open orders: %+v, %v", loss, err)
	}
}

func TestRealEventRoutesKeepWalletsAndRulesSeparate(t *testing.T) {
	ctx := context.Background()
	db := testDB(t)
	cash, err := events.OpenCash(ctx, emptyOpsTestDB(t), events.CashConfig{
		Network: "testnet", Address: "0x1000000000000000000000000000000000000000",
		Treasury: "0x2000000000000000000000000000000000000000", Token: "USDC:0x55555555555555555555555555555555",
		MaxTransfer: "50", MaxCustody: "200",
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := New(ctx, db, Config{TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret,
		AllowLoopbackHTTP: true, EventsSimulation: true, RealEvents: cash})
	if err != nil {
		t.Fatal(err)
	}
	server.oidc = &oidcClient{roles: map[string]string{}}
	h := server.Handler()
	support := testStaff(t, server, "cash-support", "support")
	operator := testStaff(t, server, "cash-operator", "operator")
	first := verifyTestWallet(t, h, 7, "testnet")
	mainnet := verifyTestWallet(t, h, 7, "mainnet")
	_, address := walletForTest(7)

	walletRequest := func(session testRequest, method, path, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, tradeURL+path, strings.NewReader(body))
		r.Header.Set("Origin", tradeURL)
		r.Header.Set("X-Sprout-Wallet", address)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Idempotency-Key", "cash-wallet-route")
		r.AddCookie(session.cookie)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got %d %s, want %d", method, path, w.Code, w.Body, want)
		}
		return w
	}

	walletRequest(first, http.MethodPost, "/v1/events/demo-credit", "{}", http.StatusOK)
	walletRequest(first, http.MethodPost, "/v1/real-events/demo-credit", "{}", http.StatusNotFound)
	walletRequest(mainnet, http.MethodGet, "/v1/real-events/account", "", http.StatusForbidden)
	const settlements = "/v1/real-events/settlements"
	request(t, h, http.MethodGet, tradeURL+settlements, nil, testRequest{}, http.StatusUnauthorized)
	walletRequest(mainnet, http.MethodGet, settlements, "", http.StatusForbidden)
	walletRequest(first, http.MethodGet, settlements+"?cursor=invalid", "", http.StatusBadRequest)
	progress := parseData[events.SettlementProgress](t, walletRequest(first, http.MethodGet, settlements, "", http.StatusOK))
	if progress.Cursor != "0" || progress.WinStreak != 0 || len(progress.Milestones) != 0 {
		t.Fatalf("unexpected cash settlements: %+v", progress)
	}
	account := parseData[events.Account](t, walletRequest(first, http.MethodGet, "/v1/real-events/account", "", http.StatusOK))
	if account.Funding != "0" || account.Credited {
		t.Fatalf("cash account included demo funds: %+v", account)
	}
	walletRequest(first, http.MethodPost, "/v1/real-events/cash/deposit", `{"amount":"10"}`, http.StatusConflict)
	walletRequest(first, http.MethodPost, "/v1/real-events/cash/withdrawal", `{"amount":"10"}`, http.StatusConflict)
	request(t, h, http.MethodGet, adminURL+"/admin-api/real-events/cash/health", nil, testRequest{}, http.StatusUnauthorized)
	health := parseData[events.CashHealth](t, request(t, h, http.MethodGet, adminURL+"/admin-api/real-events/cash/health", nil, support, http.StatusOK))
	if health.Healthy || health.Expected != "0" || health.Network != "testnet" {
		t.Fatalf("unexpected custody health: %+v", health)
	}
	state := parseData[events.AdminState](t, request(t, h, http.MethodGet, adminURL+"/admin-api/real-events/state", nil, support, http.StatusOK))
	state.Rules.Enabled = true
	input := struct {
		BaseRevision int64 `json:"baseRevision"`
		events.Rules
	}{BaseRevision: state.Revision, Rules: state.Rules}
	request(t, h, http.MethodPost, adminURL+"/admin-api/real-events/rules", input, operator, http.StatusOK)
	demo := parseData[events.AdminState](t, request(t, h, http.MethodGet, adminURL+"/admin-api/events/state", nil, support, http.StatusOK))
	if demo.Revision != 1 || !demo.Enabled || demo.Reserve != "100000" {
		t.Fatalf("cash publication changed demo rules: %+v", demo)
	}
	request(t, h, http.MethodPost, adminURL+"/admin-api/real-events/cash/withdrawals/1/approve", struct{}{}, operator, http.StatusForbidden)
}
