package events

import (
	"context"
	"database/sql"
	"strconv"
	"testing"
	"time"
)

func TestEventRiskLimitsNewOrdersAndResetsAfterRelease(t *testing.T) {
	db := eventTestDB(t)
	ctx := context.Background()
	s := New(db)
	feed := eventFeed(t, db)
	audit := func(context.Context, *sql.Tx, int64) error { return nil }
	policy, err := s.RiskPolicy(ctx)
	if err != nil || policy.Enabled || policy.Revision != 1 {
		t.Fatalf("initial risk policy %+v, %v", policy, err)
	}
	for _, user := range []int64{1, 2} {
		if _, err := s.Credit(ctx, user, "risk-credit"); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Transfer(ctx, user, "risk-transfer", "to_event", "100"); err != nil {
			t.Fatal(err)
		}
	}
	market, err := s.Markets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	intent := Intent{Symbol: "BTC", Seconds: 300, Direction: "up", Amount: "5", Revision: market.Revision}
	open := func(user int64, key string) Receipt {
		t.Helper()
		eventPrice(t, db, feed, "60000")
		receipt, err := s.fillTestOrder(ctx, user, key, intent)
		if err != nil {
			t.Fatal(err)
		}
		return receipt
	}
	settle := func(order Receipt, price string) {
		t.Helper()
		expiry := time.Now().UTC().Truncate(time.Microsecond).Add(-2 * time.Second)
		eventExec(t, db, "UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1",
			order.OrderID, expiry.Add(-5*time.Minute), expiry)
		eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'BTC',$2,$3),($1,'BTC',$2,$4)`,
			feed, price, expiry, expiry.Add(100*time.Millisecond))
		if found, err := s.settleOne(ctx); err != nil || !found {
			t.Fatalf("settle order %s: found=%v, %v", order.OrderID, found, err)
		}
	}
	assertLimited := func(user int64, want bool) {
		t.Helper()
		account, err := s.Account(ctx, user)
		if err != nil || account.OrderPaused || (account.RiskMaxAmount == "2" && account.RiskMaxOpen == 1) != want {
			t.Fatalf("wallet %d account %+v, want limited=%v, %v", user, account, want, err)
		}
	}

	settle(open(1, "risk-before-activation"), "60100")
	policy, err = s.SaveRiskPolicy(ctx, policy.Revision, RiskLimits{Enabled: true, WinLimit: 2, ProfitLimit: "100"}, audit)
	if err != nil {
		t.Fatal(err)
	}
	settle(open(1, "risk-initial-win"), "60100")
	assertLimited(1, false)
	settle(open(1, "risk-loss"), "59900")
	settle(open(1, "risk-first-win"), "60100")
	settle(open(1, "risk-tie"), "60000")
	assertLimited(1, false)
	pending := open(1, "risk-pending-order")
	trigger := open(1, "risk-second-win")
	settle(trigger, "60100")
	assertLimited(1, true)
	assertLimited(2, false)

	flags, err := s.RiskFlags(ctx, 0, "first", "active")
	if err != nil || len(flags.Items) != 1 || !flags.Items[0].WinTriggered || flags.Items[0].NetTriggered ||
		flags.Items[0].NetProfit != "7.75" || flags.Items[0].WinStreak != 2 {
		t.Fatalf("expected one streak flag: %+v, %v", flags, err)
	}
	_, err = s.fillTestOrder(ctx, 1, "risk-blocked-order", intent)
	requireEventError(t, err, "event_risk_amount_limit")
	if replay, err := s.fillTestOrder(ctx, 1, "risk-second-win", intent); err != nil || replay.OrderID != trigger.OrderID {
		t.Fatalf("original order replay %+v, %v", replay, err)
	}
	settle(pending, "59900")
	account, err := s.Account(ctx, 1)
	if err != nil || account.Open != 0 || account.RiskMaxOpen != 1 {
		t.Fatalf("existing order settled while paused %+v, %v", account, err)
	}
	bob := open(2, "risk-other-wallet")
	id, err := strconv.ParseInt(flags.Items[0].ID, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ReleaseRisk(ctx, id, audit); err != nil {
		t.Fatal(err)
	}
	assertLimited(1, false)
	released, err := s.RiskFlags(ctx, 0, "first", "released")
	if err != nil || len(released.Items) != 1 || released.Items[0].ReleasedAt == nil {
		t.Fatalf("release history %+v, %v", released, err)
	}
	settle(open(1, "risk-first-after-release"), "60100")
	assertLimited(1, false)

	if _, err = s.SaveRiskPolicy(ctx, policy.Revision, RiskLimits{Enabled: true, WinLimit: 0, ProfitLimit: "4.25"}, audit); err != nil {
		t.Fatal(err)
	}
	settle(bob, "60100")
	assertLimited(2, true)
	flags, err = s.RiskFlags(ctx, 0, "second", "active")
	if err != nil || len(flags.Items) != 1 || flags.Items[0].WinTriggered || !flags.Items[0].NetTriggered ||
		flags.Items[0].NetProfit != "4.25" {
		t.Fatalf("expected one profit flag: %+v, %v", flags, err)
	}
	assertReconciled(t, db)
}
