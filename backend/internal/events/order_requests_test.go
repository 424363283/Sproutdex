package events

import (
	"context"
	"database/sql"
	"strconv"
	"testing"
	"time"
)

func openRequestFixture(t *testing.T) (*Service, int64, Intent) {
	t.Helper()
	db := eventTestDB(t)
	ctx := context.Background()
	s := New(db)
	rules, err := policy(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	for i := range rules.Markets {
		rules.Markets[i].MinAmount = "1"
	}
	rules, err = s.Publish(ctx, rules.Revision, rules.Rules, noRiskAudit)
	if err != nil {
		t.Fatal(err)
	}
	for _, user := range []int64{1, 2} {
		if _, err := s.Credit(ctx, user, "order-test-credit"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Transfer(ctx, user, "order-test-transfer", "to_event", "100"); err != nil {
			t.Fatal(err)
		}
	}
	feed := eventFeed(t, db)
	eventPrice(t, db, feed, "60000")
	return s, feed, Intent{Symbol: "BTC", Seconds: 300, Direction: "up", Amount: "10", Revision: rules.Revision}
}

func noRiskAudit(context.Context, *sql.Tx, int64) error { return nil }

func requestStatus(t *testing.T, s *Service, user int64, id string) OrderRequest {
	t.Helper()
	requestID, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.OrderRequest(context.Background(), user, requestID)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func executeRequest(t *testing.T, s *Service, feed int64, id, price string) {
	t.Helper()
	eventExec(t, s.db, `UPDATE event_order_requests SET eligible_at=clock_timestamp() WHERE id=$1`, id)
	eventPrice(t, s.db, feed, price)
	found, err := s.fillNextRequest(context.Background())
	if !found || err != nil {
		t.Fatalf("execute request %s: found=%v, %v", id, found, err)
	}
}

func TestOrderWaitsForFreshEvidenceAndSettlementDelay(t *testing.T) {
	s, feed, intent := openRequestFixture(t)
	ctx := context.Background()
	request, err := s.SubmitOrder(ctx, 1, "timed-order", intent)
	if err != nil || request.Status != "pending" || request.OrderID != "" {
		t.Fatalf("queued %+v, %v", request, err)
	}
	if replay, err := s.SubmitOrder(ctx, 1, "timed-order", intent); err != nil || replay != request {
		t.Fatalf("queued replay %+v, %v", replay, err)
	}
	_, err = s.Transfer(ctx, 1, "timed-order", "to_funding", "1")
	requireEventError(t, err, "event_request_conflict")
	var delay time.Duration
	var micros int64
	if err := s.db.QueryRow(`SELECT (extract(epoch FROM eligible_at-received_at)*1000000)::bigint
		FROM event_order_requests WHERE id=$1`, request.RequestID).Scan(&micros); err != nil {
		t.Fatal(err)
	}
	delay = time.Duration(micros) * time.Microsecond
	if delay != time.Second {
		t.Fatalf("execution delay %v", delay)
	}
	if found, err := s.fillNextRequest(ctx); found || err != nil {
		t.Fatalf("processed before eligible: %v, %v", found, err)
	}
	if balance, err := s.Account(ctx, 1); err != nil || balance.Pending != 1 || balance.Open != 0 || balance.Frozen != "0" {
		t.Fatalf("pending account %+v, %v", balance, err)
	}
	executeRequest(t, s, feed, request.RequestID, "60030")
	filled := requestStatus(t, s, 1, request.RequestID)
	if filled.Status != "filled" || filled.OrderID == "" || filled.JournalID == "" {
		t.Fatalf("filled %+v", filled)
	}
	if replay, err := s.SubmitOrder(ctx, 1, "timed-order", intent); err != nil || replay != filled {
		t.Fatalf("filled replay %+v, %v", replay, err)
	}
	var entry string
	if err := s.db.QueryRow(`SELECT p.price::text FROM event_prices p JOIN event_orders o ON o.entry_sample=p.id
		WHERE o.id=$1`, filled.OrderID).Scan(&entry); err != nil || entry != "60030" {
		t.Fatalf("expected post-delay sample, price=%q err=%v", entry, err)
	}
	expiry := time.Now().UTC().Add(-250 * time.Millisecond).Truncate(time.Microsecond)
	eventExec(t, s.db, `UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1`,
		filled.OrderID, expiry.Add(-5*time.Minute), expiry)
	eventExec(t, s.db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'BTC',60040,$2),($1,'BTC',60050,$3)`,
		feed, expiry, expiry.Add(100*time.Millisecond))
	if found, err := s.settleOne(ctx); found || err != nil {
		t.Fatalf("settled before confirmation delay: %v, %v", found, err)
	}
	eventExec(t, s.db, `UPDATE event_orders SET accepted_at=accepted_at-interval '2 seconds',
		expires_at=expires_at-interval '2 seconds',next_attempt_at=next_attempt_at-interval '2 seconds' WHERE id=$1`, filled.OrderID)
	eventExec(t, s.db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'BTC',60040,$2),($1,'BTC',59900,$3)`,
		feed, expiry.Add(-2*time.Second), expiry.Add(-1900*time.Millisecond))
	if found, err := s.settleOne(ctx); !found || err != nil {
		t.Fatalf("settlement: %v, %v", found, err)
	}
	var outcome string
	if err := s.db.QueryRow("SELECT outcome FROM event_orders WHERE id=$1", filled.OrderID).Scan(&outcome); err != nil || outcome != "win" {
		t.Fatalf("expected expiry price to win: %q, %v", outcome, err)
	}
	progress, err := s.WinStreaks(ctx, 1, 0)
	if err != nil || progress.WinStreak != 1 || progress.Cursor == "0" || len(progress.Milestones) != 0 {
		t.Fatalf("settled order did not advance win streak: %+v, %v", progress, err)
	}
	assertReconciled(t, s.db)
}

func TestRiskTightensPendingOrdersAndDeduplicatesIncidents(t *testing.T) {
	s, feed, intent := openRequestFixture(t)
	ctx := context.Background()
	initial, err := s.RiskPolicy(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveRiskPolicy(ctx, initial.Revision, RiskLimits{Enabled: true, OrderLimit: 1}, noRiskAudit); err != nil {
		t.Fatal(err)
	}
	first, err := s.SubmitOrder(ctx, 1, "first-incident", intent)
	if err != nil || first.Status != "pending" {
		t.Fatalf("first request %+v, %v", first, err)
	}
	limited, err := s.Account(ctx, 1)
	if err != nil || limited.OrderPaused || limited.RiskMaxAmount != "2" || limited.RiskMaxOpen != 1 {
		t.Fatalf("first incident did not restrict: %+v, %v", limited, err)
	}
	executeRequest(t, s, feed, first.RequestID, "60000")
	rejected := requestStatus(t, s, 1, first.RequestID)
	if rejected.Status != "rejected" || rejected.ErrorCode != "event_risk_amount_limit" {
		t.Fatalf("expected tightened limit to reject old amount: %+v", rejected)
	}
	if replay, err := s.SubmitOrder(ctx, 1, "first-incident", intent); err != nil || replay != rejected {
		t.Fatalf("rejected replay %+v, %v", replay, err)
	}
	limited, err = s.Account(ctx, 1)
	if err != nil || limited.OrderPaused || limited.Frozen != "0" || limited.Pending != 0 {
		t.Fatalf("retry changed the incident or balance: %+v, %v", limited, err)
	}
	intent.Amount = "2"
	second, err := s.SubmitOrder(ctx, 1, "second-incident", intent)
	if err != nil || second.Status != "pending" {
		t.Fatalf("second request %+v, %v", second, err)
	}
	executeRequest(t, s, feed, second.RequestID, "60000")
	if result := requestStatus(t, s, 1, second.RequestID); result.ErrorCode != "event_risk_paused" {
		t.Fatalf("expected pause after a distinct occurrence: %+v", result)
	}
	flags, err := s.RiskFlags(ctx, 0, "first", "")
	if err != nil || len(flags.Items) != 2 || flags.Items[0].Stage != "paused" ||
		flags.Items[1].Stage != "limited" || flags.Items[1].ReleasedAt == nil ||
		flags.Items[1].RequestMetrics == nil || flags.Items[1].RequestMetrics.OrderCount != 1 ||
		flags.Items[1].PolicyRevision != initial.Revision+1 {
		t.Fatalf("expected distinct limit and pause records: %+v, %v", flags, err)
	}
	if _, err := s.OrderRequest(ctx, 2, 1); err == nil {
		t.Fatal("another wallet could read the order request")
	}
	assertReconciled(t, s.db)
}

func TestWalletSlotAndMarketExposureLimitConcurrentOrders(t *testing.T) {
	s, feed, intent := openRequestFixture(t)
	ctx := context.Background()
	intent.Amount = "2"
	rules, err := policy(ctx, s.db)
	if err != nil {
		t.Fatal(err)
	}
	for i := range rules.Markets {
		if rules.Markets[i].Symbol == intent.Symbol && rules.Markets[i].Seconds == intent.Seconds {
			rules.Markets[i].MinAmount = "3"
		}
	}
	rules, err = s.Publish(ctx, rules.Revision, rules.Rules, noRiskAudit)
	if err != nil {
		t.Fatal(err)
	}
	intent.Revision = rules.Revision
	_, err = s.SubmitOrder(ctx, 2, "below-market-minimum", intent)
	requireEventError(t, err, "event_order_amount_out_of_range")
	override := WalletRestriction{Address: "first", Action: "limit", MaxAmount: "2", MaxOpen: 1, Reason: "test override"}
	if err := s.RestrictWallet(ctx, override, noRiskAudit); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveExposureLimit(ctx, ExposureLimit{Symbol: "BTC", Seconds: 300, Direction: "up",
		BucketSeconds: 0, MaxProfit: "1.7"}, noRiskAudit); err != nil {
		t.Fatal(err)
	}
	type submission struct {
		request OrderRequest
		err     error
	}
	results := make(chan submission, 2)
	for _, key := range []string{"concurrent-a", "concurrent-b"} {
		go func() {
			request, err := s.SubmitOrder(ctx, 1, key, intent)
			results <- submission{request, err}
		}()
	}
	var pending []OrderRequest
	blocked := 0
	for range 2 {
		result := <-results
		if result.err != nil {
			requireEventError(t, result.err, "event_risk_order_limit")
			blocked++
		} else {
			pending = append(pending, result.request)
		}
	}
	if len(pending) != 1 || blocked != 1 {
		t.Fatalf("pending=%+v blocked=%d", pending, blocked)
	}
	executeRequest(t, s, feed, pending[0].RequestID, "60000")
	if result := requestStatus(t, s, 1, pending[0].RequestID); result.Status != "filled" {
		t.Fatalf("first wallet fill %+v", result)
	}
	override.Address = "second"
	if err := s.RestrictWallet(ctx, override, noRiskAudit); err != nil {
		t.Fatal(err)
	}
	second, err := s.SubmitOrder(ctx, 2, "second-wallet", intent)
	if err != nil {
		t.Fatal(err)
	}
	executeRequest(t, s, feed, second.RequestID, "60000")
	if result := requestStatus(t, s, 2, second.RequestID); result.ErrorCode != "event_market_exposure_limit" {
		t.Fatalf("expected aggregate market cap to reject another wallet: %+v", result)
	}
	hits, err := s.ExposureHits(ctx, 0, "second")
	if err != nil || len(hits.Items) != 1 || hits.Items[0].RuleID == 0 || hits.Items[0].ID != second.RequestID {
		t.Fatalf("exposure hit was not attributed to the rule: %+v, %v", hits, err)
	}
	balance, err := s.Account(ctx, 2)
	if err != nil || balance.Frozen != "0" || balance.Event != "100" {
		t.Fatalf("exposure rejection moved funds: %+v, %v", balance, err)
	}
	assertReconciled(t, s.db)
}

func TestDelayedOrderRejectsPriceDeviationAndExpiredQuote(t *testing.T) {
	s, feed, intent := openRequestFixture(t)
	ctx := context.Background()
	request, err := s.SubmitOrder(ctx, 1, "slippage-order", intent)
	if err != nil {
		t.Fatal(err)
	}
	executeRequest(t, s, feed, request.RequestID, "60200")
	if result := requestStatus(t, s, 1, request.RequestID); result.ErrorCode != "event_price_deviation" {
		t.Fatalf("expected rejection on price deviation: %+v", result)
	}
	request, err = s.SubmitOrder(ctx, 1, "timed-out-order", intent)
	if err != nil {
		t.Fatal(err)
	}
	eventExec(t, s.db, `UPDATE event_order_requests SET eligible_at=clock_timestamp()-interval '6 seconds',
		deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1`, request.RequestID)
	if result := requestStatus(t, s, 1, request.RequestID); result.Status != "pending" || result.ErrorCode != "" {
		t.Fatalf("request status should wait for the worker's decision: %+v", result)
	}
	if found, err := s.fillNextRequest(ctx); !found || err != nil {
		t.Fatalf("timeout processing: %v, %v", found, err)
	}
	if result := requestStatus(t, s, 1, request.RequestID); result.ErrorCode != "event_quote_timeout" {
		t.Fatalf("expected terminal quote timeout: %+v", result)
	}
	balance, err := s.Account(ctx, 1)
	if err != nil || balance.Frozen != "0" || balance.Event != "100" || balance.Pending != 0 {
		t.Fatalf("rejected requests reserved funds or capacity: %+v, %v", balance, err)
	}
	assertReconciled(t, s.db)
}
