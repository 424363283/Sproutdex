package events

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

func TestPartnerLifecycleCommissionCapsAndMidnightCredit(t *testing.T) {
	db := eventTestDB(t)
	ctx := context.Background()
	s := New(db)
	audit := func(context.Context, *sql.Tx, int64) error { return nil }
	eventExec(t, db, "INSERT INTO wallet_users(id,address) VALUES (3,'lead'),(4,'customer'),(5,'candidate')")
	admin, err := s.PartnerAdmin(ctx, 0)
	if err != nil || admin.Policy.Enabled || admin.Policy.DailyLimit != "50" || admin.Budget != "0" {
		t.Fatalf("default partner program %+v, %v", admin, err)
	}
	plan := PartnerPolicy{Revision: 1, Enabled: true, DailyLimit: "1", CustomerLimit: "1"}
	requireEventError(t, s.SavePartnerPolicy(ctx, plan, audit), "partner_budget_unfunded")
	for range 2 {
		if err := s.FundDemoPartners(ctx, "100", "start-funding", audit); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SavePartnerPolicy(ctx, plan, audit); err != nil {
		t.Fatal(err)
	}
	requireEventError(t, s.SavePartnerPolicy(ctx, plan, audit), "partner_policy_changed")

	activate := func(user int64, sponsor string) string {
		t.Helper()
		if err := s.ApplyPartner(ctx, user, sponsor); err != nil {
			t.Fatal(err)
		}
		state, err := s.PartnerState(ctx, user)
		if err != nil || state.Partner == nil || state.Partner.Status != "pending" || state.Partner.Code != "" {
			t.Fatalf("unapproved promoter %+v, %v", state, err)
		}
		if err := s.ReviewPartner(ctx, user, "approve", audit); err != nil {
			t.Fatal(err)
		}
		state, err = s.PartnerState(ctx, user)
		if err != nil || !partnerCodePattern.MatchString(state.Partner.Code) {
			t.Fatalf("approved promoter %+v, %v", state, err)
		}
		return state.Partner.Code
	}
	root := activate(1, "")
	branch := activate(2, root)
	lead := activate(3, branch)
	requireEventError(t, s.ApplyPartner(ctx, 5, lead), "invalid_partner_sponsor")
	requireEventError(t, s.BindPartnerReferral(ctx, 3, lead), "partner_referral_ineligible")
	for range 2 {
		if err := s.BindPartnerReferral(ctx, 4, lead); err != nil {
			t.Fatal(err)
		}
	}
	requireEventError(t, s.BindPartnerReferral(ctx, 4, root), "partner_referral_already_bound")
	state, err := s.PartnerState(ctx, 1)
	if err != nil || len(state.Team) != 3 || state.Team[2].Customers != 1 || state.DirectPartners != 1 {
		t.Fatalf("three-level team %+v, %v", state, err)
	}
	if _, err := s.Credit(ctx, 4, "customer-credit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 4, "customer-funding", "to_event", "500"); err != nil {
		t.Fatal(err)
	}
	feed := eventFeed(t, db)
	open := func(key, stake string, duration int) Receipt {
		t.Helper()
		eventPrice(t, db, feed, "60000")
		order, err := s.fillTestOrder(ctx, 4, key, Intent{Symbol: "BTC", Seconds: duration, Direction: "up", Amount: stake, Revision: 1})
		if err != nil {
			t.Fatal(err)
		}
		return order
	}
	settle := func(order Receipt, closePrice string) time.Time {
		t.Helper()
		expiry := time.Now().UTC().Add(-2 * time.Second)
		eventExec(t, db, "UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1",
			order.OrderID, expiry.Add(-5*time.Minute), expiry)
		eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at)
			VALUES ($1,'BTC',$2,$3),($1,'BTC',$2,$4)`, feed, closePrice, expiry, expiry.Add(time.Second))
		if found, err := s.settleOne(ctx); err != nil || !found {
			t.Fatalf("settlement found=%v, %v", found, err)
		}
		var settledAt time.Time
		if err := db.QueryRow("SELECT settled_at FROM event_orders WHERE id=$1", order.OrderID).Scan(&settledAt); err != nil {
			t.Fatal(err)
		}
		return settledAt
	}
	won := open("commission-win", "100", 300)
	partial := open("commission-partial", "100", 300)
	capped := open("commission-capped", "100", 300)
	hour := open("commission-hour", "100", 3600)
	var partialTotal int64
	if err := db.QueryRow("SELECT coalesce(sum(amount),0) FROM event_partner_accruals WHERE order_id=$1", partial.OrderID).Scan(&partialTotal); err != nil || partialTotal != 182000 {
		t.Fatalf("remaining budget allocated %d micro USDC: %v", partialTotal, err)
	}
	for _, order := range []Receipt{capped, hour} {
		var count int
		if err := db.QueryRow("SELECT count(*) FROM event_partner_accruals WHERE order_id=$1", order.OrderID).Scan(&count); err != nil || count != 0 {
			t.Fatalf("ineligible order reserved %d allocations: %v", count, err)
		}
	}
	settledAt := settle(won, "60001")
	for user, want := range map[int64]string{1: "0.0818", 2: "0.2454", 3: "0.4908"} {
		state, err := s.PartnerState(ctx, user)
		if err != nil || state.Pending != want || state.Credited != "0" || len(state.Entries) != 1 {
			t.Fatalf("partner %d before day cut %+v, %v", user, state, err)
		}
	}
	zone := time.FixedZone("Shanghai", 8*60*60)
	y, m, day := settledAt.In(zone).Date()
	cut := time.Date(y, m, day+1, 0, 0, 0, 0, zone)
	if found, err := s.creditPartnerDue(ctx, cut.Add(-time.Microsecond)); err != nil || found {
		t.Fatalf("commission issued before midnight: %v %v", found, err)
	}
	for i := range 4 {
		found, err := s.creditPartnerDue(ctx, cut)
		if err != nil || found != (i < 3) {
			t.Fatalf("credit result %d: %v, %v", i, found, err)
		}
	}
	for user, want := range map[int64]string{1: "0.0818", 2: "0.2454", 3: "0.4908"} {
		acct, err := s.Account(ctx, user)
		if err != nil || acct.Funding != want {
			t.Fatalf("agent %d account %+v, %v", user, acct, err)
		}
		ledger, err := s.Ledger(ctx, user, 0)
		if err != nil || len(ledger.Items) != 1 || ledger.Items[0].Kind != "partner_credit" {
			t.Fatalf("agent %d commission ledger %+v, %v", user, ledger, err)
		}
	}
	settle(partial, "59999")
	loss := open("commission-loss", "10", 300)
	settle(loss, "59999")
	admin, err = s.PartnerAdmin(ctx, 0)
	if err != nil || admin.Budget != "99.182" || admin.Locked != "0" || admin.Credited != "0.818" {
		t.Fatalf("budget after credit and refund %+v, %v", admin, err)
	}
	if err := s.ReviewPartner(ctx, 3, "suspend", audit); err != nil {
		t.Fatal(err)
	}
	state, err = s.PartnerState(ctx, 3)
	if err != nil || state.Partner.Code != "" || state.Credited != "0.4908" {
		t.Fatalf("suspended partner %+v, %v", state, err)
	}
	ledger, err := s.Ledger(ctx, 4, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range ledger.Items {
		for _, posting := range entry.Postings {
			if posting.From == "partner_budget" || posting.From == "partner_locked" {
				t.Fatalf("internal budget visible to customer: %+v", posting)
			}
		}
	}
	assertReconciled(t, db)
}

func TestPartnerTreasuryIsSeparateFromCustodyReserve(t *testing.T) {
	f := newCashFixture(t)
	ctx := context.Background()
	cfg := f.config
	cfg.PartnerTreasury = "0x5000000000000000000000000000000000000000"
	cash, err := OpenCash(ctx, f.Engine.db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	f.Cash = cash
	move := coreSend(7, cfg.PartnerTreasury, cfg.Address, "100", 0, time.Now())
	f.observe(100, move)
	f.observe(100, move)
	admin, err := cash.Engine.PartnerAdmin(ctx, 0)
	if err != nil || admin.Budget != "100" || admin.Treasury != cfg.PartnerTreasury {
		t.Fatalf("partner treasury %+v, %v", admin, err)
	}
	health, err := cash.Health(ctx)
	if err != nil || health.Reserve != "0" || health.Expected != "100" || !health.Healthy {
		t.Fatalf("custody reserve %+v, %v", health, err)
	}
	cfg.PartnerTreasury = "0x6000000000000000000000000000000000000000"
	if _, err := OpenCash(ctx, f.Engine.db, cfg); err == nil {
		t.Fatal("changed the pinned partner treasury")
	}
	assertReconciled(t, cash.Engine.db)
}
