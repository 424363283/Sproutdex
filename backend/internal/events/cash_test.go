package events

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	custodyWallet = "0x1000000000000000000000000000000000000000"
	reserveWallet = "0x2000000000000000000000000000000000000000"
	firstWallet   = "0x3000000000000000000000000000000000000000"
	secondWallet  = "0x4000000000000000000000000000000000000000"
	testUSDCToken = "USDC:0x55555555555555555555555555555555"
)

type cashFixture struct {
	*Cash
	t       *testing.T
	created time.Time
	through int64
}

func newCashFixture(t *testing.T) *cashFixture {
	t.Helper()
	ctx := context.Background()
	db := emptyEventDB(t)
	cfg := CashConfig{Network: "testnet", Address: custodyWallet, Treasury: reserveWallet, Token: testUSDCToken,
		MaxTransfer: "250", MaxCustody: "2000"}
	c, err := OpenCash(ctx, db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenCash(ctx, db, cfg); err != nil {
		t.Fatalf("reopen custody schema: %v", err)
	}
	var created time.Time
	if err := db.QueryRow("SELECT created_at FROM event_custody").Scan(&created); err != nil {
		t.Fatal(err)
	}
	return &cashFixture{Cash: c, t: t, created: created, through: created.UnixMilli()}
}

func (f *cashFixture) observe(balance int64, rows ...coreMovement) {
	f.t.Helper()
	f.through = max(f.through+1, time.Now().UnixMilli())
	for _, row := range rows {
		f.through = max(f.through, row.Time)
	}
	err := f.applyObservation(context.Background(), f.created, cashObservation{
		Balance: balance * micro, Through: f.through, SnapshotMatches: true, Movements: rows,
	})
	if err != nil {
		f.t.Fatal(err)
	}
}

func coreSend(id int, sender, recipient, value string, nonce int64, received time.Time) coreMovement {
	var m coreMovement
	m.Hash = fmt.Sprintf("0x%064x", id)
	m.Time = received.UnixMilli()
	m.Delta.Type = "send"
	m.Delta.User, m.Delta.Destination = sender, recipient
	m.Delta.SourceDex, m.Delta.DestinationDex = "spot", "spot"
	m.Delta.Token, m.Delta.Amount = "USDC", value
	m.Delta.Nonce = nonce
	return m
}

func (f *cashFixture) wallet(address string) int64 {
	f.t.Helper()
	user, err := f.WalletID(context.Background(), address)
	if err != nil {
		f.t.Fatal(err)
	}
	return user
}

func (f *cashFixture) request(user int64, id, kind, value string) CashRequest {
	f.t.Helper()
	item, err := f.Request(context.Background(), user, id, kind, value)
	if err != nil {
		f.t.Fatal(err)
	}
	return item
}

func TestCustodyEndToEndKeepsSettlementDuringMismatch(t *testing.T) {
	f := newCashFixture(t)
	ctx := context.Background()
	db := f.Engine.db
	user := f.wallet(firstWallet)
	other := f.wallet(secondWallet)
	health, err := f.Health(ctx)
	if err != nil || health.Healthy || health.Reserve != "0" || health.Address != custodyWallet {
		t.Fatalf("uninitialized custody health %+v, %v", health, err)
	}
	state, err := f.Engine.Markets(ctx)
	if err != nil || state.Enabled {
		t.Fatalf("new cash ledger must start paused: %+v, %v", state.Policy, err)
	}
	_, err = f.Engine.Credit(ctx, user, "cash-credit-attempt")
	requireEventError(t, err, "demo_credit_unavailable")
	f.observe(0)
	deposit := f.request(user, "deposit-first", "deposit", "20")
	retry := f.request(user, "deposit-first", "deposit", "20.00")
	if deposit.Action == nil || retry.Action == nil || *deposit.Action != *retry.Action ||
		deposit.Action.Destination != custodyWallet || deposit.Wallet != firstWallet {
		t.Fatalf("deposit must return the same exact action for retry: %+v %+v", deposit, retry)
	}
	misdelivered := coreSend(1, firstWallet, secondWallet, "20", deposit.Action.Nonce, time.Now())
	wrongToken := coreSend(2, firstWallet, custodyWallet, "20", deposit.Action.Nonce, time.Now())
	wrongToken.Delta.Token = "USDC:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	wrongRoute := coreSend(3, firstWallet, custodyWallet, "20", deposit.Action.Nonce, time.Now())
	wrongRoute.Delta.DestinationDex = ""
	unallocated := coreSend(4, secondWallet, custodyWallet, "20", deposit.Action.Nonce, time.Now())
	first := coreSend(5, firstWallet, custodyWallet, "20.00000000", deposit.Action.Nonce, time.Now())
	f.observe(40, misdelivered, wrongToken, wrongRoute, unallocated, first, first)
	f.observe(40, first)
	acct, err := f.Engine.Account(ctx, user)
	if err != nil || acct.Funding != "20" {
		t.Fatalf("unexpected balance %+v, %v", acct, err)
	}
	acct, err = f.Engine.Account(ctx, other)
	if err != nil || acct.Funding != "0" {
		t.Fatalf("other wallet credited %+v, %v", acct, err)
	}
	health, err = f.Health(ctx)
	if err != nil || !health.Healthy || health.Unallocated != "20" || health.Expected != "40" {
		t.Fatalf("unallocated deposit not segregated: %+v, %v", health, err)
	}

	second := f.request(user, "deposit-second", "deposit", "20")
	f.observe(60, coreSend(6, firstWallet, custodyWallet, "20", second.Action.Nonce, time.Now()))
	f.observe(60, first)
	if _, err := f.Engine.Transfer(ctx, user, "trade-funding", "to_event", "25"); err != nil {
		t.Fatal(err)
	}
	state.Enabled = true
	published, err := f.Engine.Publish(ctx, state.Revision, state.Rules, func(ctx context.Context, tx *sql.Tx, _ int64) error {
		return CashAudit(ctx, tx, "test-operator", "publish", "rules")
	})
	if err != nil {
		t.Fatal(err)
	}
	feed := eventFeed(t, db)
	eventPrice(t, db, feed, "100")
	intent := Intent{Symbol: "BTC", Seconds: 180, Direction: "up", Amount: "10", Revision: published.Revision}
	_, err = f.Engine.fillTestOrder(ctx, user, "order-without-reserve", intent)
	requireEventError(t, err, "event_insufficient_reserve")
	f.observe(160, coreSend(7, reserveWallet, custodyWallet, "100", 0, time.Now()))
	order, err := f.Engine.fillTestOrder(ctx, user, "order-with-reserve", intent)
	if err != nil {
		t.Fatal(err)
	}
	health, err = f.Health(ctx)
	if err != nil || health.Reserve != "91.92" || health.Reserved != "8.08" {
		t.Fatalf("profit was not reserved %+v, %v", health, err)
	}
	f.observe(159)
	_, err = f.Engine.fillTestOrder(ctx, user, "paused-order", intent)
	requireEventError(t, err, "event_cash_reconciliation_paused")

	expiry := time.Now().Add(-2 * time.Second).UTC().Truncate(time.Microsecond)
	eventExec(t, db, "UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1",
		order.OrderID, expiry.Add(-3*time.Minute), expiry)
	eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'BTC',101,$2),($1,'BTC',102,$3)`,
		feed, expiry.Add(-time.Second), expiry.Add(time.Second))
	if found, err := f.Engine.settleOne(ctx); err != nil || !found {
		t.Fatalf("settlement while paused found=%v err=%v", found, err)
	}
	acct, err = f.Engine.Account(ctx, user)
	if err != nil || acct.Event != "33.08" || acct.Frozen != "0" {
		t.Fatalf("unexpected settled balance %+v, %v", acct, err)
	}
	f.observe(160)
	if _, err := f.Engine.Transfer(ctx, user, "withdraw-funding", "to_funding", "33.08"); err != nil {
		t.Fatal(err)
	}

	withdrawal := f.request(user, "withdraw-first", "withdrawal", "40")
	var id int64
	if _, err := fmt.Sscan(withdrawal.ID, &id); err != nil {
		t.Fatal(err)
	}
	if _, err = f.Review(ctx, id, "operator-one", "prepare"); err != nil {
		t.Fatal(err)
	}
	_, err = f.Review(ctx, id, "operator-one", "approve")
	requireEventError(t, err, "event_cash_independent_approval_required")
	if _, err = f.Review(ctx, id, "approver-two", "approve"); err != nil {
		t.Fatal(err)
	}
	_, err = f.Review(ctx, id, "approver-two", "reject")
	requireEventError(t, err, "event_cash_state_changed")
	page, err := f.Requests(ctx, 0, 0)
	if err != nil || len(page.Items) != 1 || page.Items[0].Action == nil {
		t.Fatalf("missing approved signing instruction %+v, %v", page, err)
	}
	instruction := page.Items[0].Action
	if instruction.Destination != firstWallet || instruction.Amount != "40" || instruction.HyperliquidChain != "Testnet" {
		t.Fatalf("wrong withdrawal action %+v", instruction)
	}
	wrongTokenPayment := coreSend(8, custodyWallet, firstWallet, "40", instruction.Nonce, time.Now())
	wrongTokenPayment.Delta.Token = "USDT"
	f.observe(160, wrongTokenPayment)
	ownerPage, err := f.Requests(ctx, user, 0)
	if err != nil || ownerPage.Items[0].Hash != "" || ownerPage.Items[0].State != "approved" || ownerPage.Items[0].Action != nil {
		t.Fatalf("uncertain withdrawal should remain frozen %+v, %v", ownerPage, err)
	}
	payment := coreSend(10, custodyWallet, firstWallet, "40", instruction.Nonce, time.Now())
	f.observe(120, payment)
	f.observe(120, payment)
	ownerPage, err = f.Requests(ctx, user, 0)
	if err != nil || ownerPage.Items[0].State != "confirmed" || ownerPage.Items[0].Hash != payment.Hash {
		t.Fatalf("withdrawal not confirmed from canonical receipt %+v, %v", ownerPage, err)
	}
	var frozen int64
	if err := db.QueryRow("SELECT balance FROM event_accounts WHERE account=$1", userAccount(user, "withdrawing")).Scan(&frozen); err != nil || frozen != 0 {
		t.Fatalf("withdrawal frozen amount=%d, err=%v", frozen, err)
	}
	health, err = f.Health(ctx)
	if err != nil || !health.Healthy || health.Expected != "120" || health.Reserved != "0" {
		t.Fatalf("unexpected closing health %+v, %v", health, err)
	}
	assertReconciled(t, db)

	// An unauthorized payment must still pause trading if an intervening
	// balance change masks it in the balance snapshot.
	f.observe(120, coreSend(12, custodyWallet, secondWallet, "10", instruction.Nonce, time.Now()))
	health, err = f.Health(ctx)
	if err != nil || health.Healthy {
		t.Fatalf("unmatched payout did not halt custody %+v, %v", health, err)
	}
}

func TestCustodyRejectsSharedSchemaAndConcurrentWithdrawal(t *testing.T) {
	ctx := context.Background()
	f := newCashFixture(t)
	tx, err := f.Engine.db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, tx); err == nil {
		t.Fatal("simulation migration accepted custody schema")
	}
	tx.Rollback()
	cfg := f.config
	cfg.Network = "mainnet"
	if _, err := OpenCash(ctx, f.Engine.db, cfg); err == nil {
		t.Fatal("custody network can be changed in place")
	}
	if _, err := OpenCash(ctx, eventTestDB(t), f.config); err == nil {
		t.Fatal("custody service accepted simulation schema")
	}
	f.observe(0)
	user := f.wallet(firstWallet)
	deposit := f.request(user, "deposit-first", "deposit", "20")
	f.observe(20, coreSend(11, firstWallet, custodyWallet, "20", deposit.Action.Nonce, time.Now()))
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := f.Request(ctx, user, fmt.Sprintf("withdraw-%d", i), "withdrawal", "15")
			results <- err
		}()
	}
	wg.Wait()
	close(results)
	var accepted int
	for err := range results {
		if err == nil {
			accepted++
		} else {
			requireEventError(t, err, "event_insufficient_balance")
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted %d concurrent withdrawals", accepted)
	}
	page, err := f.Requests(ctx, user, 0)
	if err != nil || !strings.HasPrefix(page.Items[0].Kind, "withdrawal") {
		t.Fatalf("withdrawal history %+v, %v", page, err)
	}
	var id int64
	if _, err := fmt.Sscan(page.Items[0].ID, &id); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Review(ctx, id, "approver", "reject"); err != nil {
		t.Fatal(err)
	}
	account, err := f.Engine.Account(ctx, user)
	if err != nil || account.Funding != "20" {
		t.Fatalf("withdrawal not returned %+v, %v", account, err)
	}
}

type cashObserverFunc func(context.Context, int64) (cashObservation, error)

func (observe cashObserverFunc) Observe(ctx context.Context, start int64) (cashObservation, error) {
	return observe(ctx, start)
}

func TestCustodyRetriesDelayedLedgerFromLastBalancedCheckpoint(t *testing.T) {
	f := newCashFixture(t)
	ctx := context.Background()
	f.observe(0)
	user := f.wallet(firstWallet)
	deposit := f.request(user, "deposit-delayed", "deposit", "20")
	movement := coreSend(30, firstWallet, custodyWallet, "20", deposit.Action.Nonce, deposit.CreatedAt.Add(time.Second))

	// Balance becomes visible in the spot API while the ledger view lags
	// longer than the ordinary polling overlap.
	f.through = movement.Time + (6 * time.Minute).Milliseconds()
	f.observe(20)
	f.Cash.core = cashObserverFunc(func(_ context.Context, start int64) (cashObservation, error) {
		result := cashObservation{Balance: 20 * micro, Through: f.through + 1, SnapshotMatches: true}
		if start <= movement.Time {
			result.Movements = []coreMovement{movement}
		}
		return result, nil
	})
	if err := f.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	funding, err := f.Engine.Account(ctx, user)
	if err != nil || funding.Funding != "20" {
		t.Fatalf("late ledger receipt was missed: %+v, %v", funding, err)
	}
	health, err := f.Health(ctx)
	if err != nil || !health.Healthy || health.Expected != "20" {
		t.Fatalf("reconciliation did not recover: %+v, %v", health, err)
	}
}

func TestCustodyCreditsAuthorizedTransferAfterSigningWindow(t *testing.T) {
	f := newCashFixture(t)
	ctx := context.Background()
	f.observe(0)
	user := f.wallet(firstWallet)
	deposit := f.request(user, "deposit-late", "deposit", "20")
	received := deposit.CreatedAt.Add(16 * time.Minute)
	f.observe(20, coreSend(31, firstWallet, custodyWallet, "20", deposit.Action.Nonce, received))
	account, err := f.Engine.Account(ctx, user)
	if err != nil || account.Funding != "20" {
		t.Fatalf("the signed deposit did not credit its owner: %+v, %v", account, err)
	}
}

func TestCustodyHidesStalePayoutInstructions(t *testing.T) {
	f := newCashFixture(t)
	ctx := context.Background()
	f.observe(0)
	user := f.wallet(firstWallet)
	deposit := f.request(user, "deposit-payout", "deposit", "20")
	f.observe(20, coreSend(32, firstWallet, custodyWallet, "20", deposit.Action.Nonce, time.Now()))
	withdrawal := f.request(user, "withdraw-payout", "withdrawal", "10")
	var id int64
	if _, err := fmt.Sscan(withdrawal.ID, &id); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Review(ctx, id, "operator-one", "prepare"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.Review(ctx, id, "approver-two", "approve"); err != nil {
		t.Fatal(err)
	}
	assertAction := func(want bool) {
		t.Helper()
		page, err := f.Requests(ctx, 0, 0)
		if err != nil || len(page.Items) != 1 || (page.Items[0].Action != nil) != want || page.Items[0].State != "approved" {
			t.Fatalf("approved payout action available=%v: %+v, %v", want, page, err)
		}
	}
	assertAction(true)
	f.observe(19)
	assertAction(false)
	f.observe(20)
	assertAction(true)
	eventExec(t, f.Engine.db, "UPDATE event_cash_requests SET approved_at=clock_timestamp()-interval '61 minutes',nonce=nonce-3660000 WHERE id=$1", id)
	assertAction(false)
}
