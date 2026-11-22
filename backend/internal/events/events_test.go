package events

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"reflect"
	"sync"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

func emptyEventDB(t *testing.T) *sql.DB {
	t.Helper()
	dsn := os.Getenv("SPROUT_OPS_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("SPROUT_OPS_TEST_DATABASE_URL is required for PostgreSQL integration tests")
	}
	origin, err := url.Parse(dsn)
	if err != nil || (origin.Scheme != "postgres" && origin.Scheme != "postgresql") {
		t.Fatal("expected a PostgreSQL test URL")
	}
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		t.Fatal(err)
	}
	schemaName := fmt.Sprintf("events_test_%x", random)
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close() })
	eventExec(t, admin, "CREATE SCHEMA "+schemaName)
	t.Cleanup(func() { _, _ = admin.Exec("DROP SCHEMA " + schemaName + " CASCADE") })
	query := origin.Query()
	query.Set("search_path", schemaName)
	origin.RawQuery = query.Encode()
	db, err := sql.Open("postgres", origin.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func eventTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db := emptyEventDB(t)
	eventExec(t, db, `CREATE TABLE wallet_users(id bigint PRIMARY KEY, address text NOT NULL, mode text NOT NULL DEFAULT 'testnet');
		INSERT INTO wallet_users(id,address) VALUES (1, 'first'), (2, 'second')`)
	for range 2 {
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if err := Migrate(context.Background(), tx); err != nil {
			_ = tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func eventExec(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatal(err)
	}
}

func eventFeed(t *testing.T, db *sql.DB) int64 {
	t.Helper()
	var id int64
	if err := db.QueryRow("INSERT INTO event_feeds DEFAULT VALUES RETURNING id").Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func eventPrice(t *testing.T, db *sql.DB, feed int64, price string) string {
	t.Helper()
	var id string
	if err := db.QueryRow("INSERT INTO event_prices(feed_id,symbol,price) VALUES ($1,'BTC',$2) RETURNING id::text", feed, price).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func requireEventError(t *testing.T, err error, code string) {
	t.Helper()
	var problem *Problem
	if !errors.As(err, &problem) || problem.Code != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func assertReconciled(t *testing.T, db *sql.DB) {
	t.Helper()
	var mismatches int
	err := db.QueryRow(`SELECT count(*) FROM event_accounts a WHERE a.balance::numeric <>
		coalesce((SELECT sum(amount) FROM event_postings p WHERE p.credit=a.account),0)
		-coalesce((SELECT sum(amount) FROM event_postings p WHERE p.debit=a.account),0)`).Scan(&mismatches)
	if err != nil || mismatches != 0 {
		t.Fatalf("ledger mismatches=%d, %v", mismatches, err)
	}
}

func TestEventMoneyPrecisionAndVerdicts(t *testing.T) {
	for _, input := range []string{"0", "-1", "1.0000001", "1e3", " 1", "1000000.000001"} {
		if _, ok := units(input); ok {
			t.Fatalf("accepted amount %q", input)
		}
	}
	stake, ok := units("100.000001")
	if !ok || amount(stake) != "100.000001" || amount(profit(stake, 8500)) != "85" || amount(profit(stake, 8000)) != "80" {
		t.Fatal("payout precision changed")
	}
	if outcome("up", 1) != "win" || outcome("up", -1) != "loss" ||
		outcome("down", 1) != "loss" || outcome("down", -1) != "win" || outcome("down", 0) != "tie" {
		t.Fatal("unexpected direction comparison")
	}
}

func TestEventChartUsesOracleSamplesAndPreservesGaps(t *testing.T) {
	db := eventTestDB(t)
	feed := eventFeed(t, db)
	base := time.Now().UTC().Truncate(time.Minute).Add(-4 * time.Minute)
	eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at)
		VALUES ($1,'BTC','60000.02',$2),($1,'BTC','59999.87',$3),
		       ($1,'BTC','60008.31',$4),($1,'BTC','60010.15',$5),($1,'ETH','3500',$2)`,
		feed, base, base.Add(time.Second), base.Add(2*time.Second), base.Add(2*time.Minute))
	s := New(db)
	bars, err := s.Chart(context.Background(), "BTC", 60, time.Time{}, 100)
	if err != nil || len(bars) != 2 {
		t.Fatalf("bars %+v, %v", bars, err)
	}
	first, last := bars[0], bars[1]
	if !first.Time.Equal(base) || !last.Time.Equal(base.Add(2*time.Minute)) ||
		first.Open != "60000.02" || first.Low != "59999.87" || first.High != "60008.31" ||
		first.Close != "60008.31" || last.Close != "60010.15" {
		t.Fatalf("chart samples %+v", bars)
	}
	historical, err := s.Chart(context.Background(), "BTC", 60, base.Add(time.Second), 100)
	if err != nil || len(historical) != 1 || historical[0].Close != "59999.87" {
		t.Fatalf("historical bars %+v, %v", historical, err)
	}
	_, err = s.Chart(context.Background(), "BTC", 1, time.Time{}, 100)
	requireEventError(t, err, "invalid_event_chart")
}

func TestEventMarketOrderLocksLatestOraclePrice(t *testing.T) {
	db := eventTestDB(t)
	s := New(db)
	ctx := context.Background()
	if _, err := s.Credit(ctx, 1, "credit-market"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 1, "transfer-market", "to_event", "100"); err != nil {
		t.Fatal(err)
	}

	intent := Intent{Symbol: "BTC", Seconds: 300, Direction: "up", Amount: "5", Revision: 1}
	_, err := s.fillTestOrder(ctx, 1, "market-order", intent)
	requireEventError(t, err, "event_quote_unavailable")

	feed := eventFeed(t, db)
	old := eventPrice(t, db, feed, "60000")
	eventPrice(t, db, feed, "60003.25")
	legacy := intent
	legacy.QuoteID = old
	first, err := s.fillTestOrder(ctx, 1, "market-order", legacy)
	if err != nil {
		t.Fatal(err)
	}

	eventPrice(t, db, feed, "60008")
	replay, err := s.fillTestOrder(ctx, 1, "market-order", legacy)
	if err != nil || replay != first {
		t.Fatalf("market replay %+v, %v", replay, err)
	}
	if _, err := s.fillTestOrder(ctx, 1, "next-market-order", intent); err != nil {
		t.Fatal(err)
	}
	page, err := s.Orders(ctx, 1, 0, "", "open")
	if err != nil || len(page.Items) != 2 || page.Items[0].EntryPrice != "60008" || page.Items[1].EntryPrice != "60003.25" {
		t.Fatalf("market fills %+v, %v", page, err)
	}
	for _, order := range page.Items {
		if order.EntryObservedAt.After(order.AcceptedAt) || order.ExpiresAt.Sub(order.AcceptedAt) != 5*time.Minute {
			t.Fatalf("market fill timestamps %+v", order)
		}
	}
}

func TestEventOrderConcurrencyAndReplay(t *testing.T) {
	db := eventTestDB(t)
	// Exercise the global cap from policies published before per-market limits.
	eventExec(t, db, `UPDATE event_rules SET settings = settings - 'maxOpenBySymbol' ||
		jsonb_build_object('maxOpen', 3, 'markets', (SELECT jsonb_agg(market - 'maxOpen')
		FROM jsonb_array_elements(settings->'markets') AS market)) WHERE revision=1`)
	s := New(db)
	ctx := context.Background()
	credit, err := s.Credit(ctx, 1, "credit-first")
	if err != nil {
		t.Fatal(err)
	}
	if replay, err := s.Credit(ctx, 1, "credit-first"); err != nil || replay != credit {
		t.Fatalf("credit replay %+v, %v", replay, err)
	}
	_, err = s.Credit(ctx, 1, "credit-again")
	requireEventError(t, err, "event_already_credited")
	if _, err := s.Credit(ctx, 2, "credit-first"); err != nil {
		t.Fatal(err)
	}
	transfer, err := s.Transfer(ctx, 1, "transfer-first", "to_event", "1000")
	if err != nil {
		t.Fatal(err)
	}
	if replay, err := s.Transfer(ctx, 1, "transfer-first", "to_event", "1000.00"); err != nil || replay != transfer {
		t.Fatalf("transfer replay %+v, %v", replay, err)
	}
	_, err = s.Transfer(ctx, 1, "transfer-first", "to_event", "100")
	requireEventError(t, err, "event_request_conflict")

	feed := eventFeed(t, db)
	eventPrice(t, db, feed, "60000")
	intent := Intent{Symbol: "BTC", Seconds: 300, Direction: "up", Amount: "100", Revision: 1}

	type result struct {
		key     string
		receipt Receipt
		err     error
	}
	results := make(chan result, 8)
	var workers sync.WaitGroup
	for i := range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			key := fmt.Sprintf("order-%03d", i)
			receipt, err := s.fillTestOrder(ctx, 1, key, intent)
			results <- result{key, receipt, err}
		}()
	}
	workers.Wait()
	close(results)
	accepted := 0
	for item := range results {
		if item.err != nil {
			requireEventError(t, item.err, "event_order_limit")
			continue
		}
		accepted++
		if replay, err := s.fillTestOrder(ctx, 1, item.key, intent); err != nil || item.receipt != replay {
			t.Fatalf("order replay %+v, %v", replay, err)
		}
	}
	if accepted != 3 {
		t.Fatalf("accepted %d orders", accepted)
	}
	account, err := s.Account(ctx, 1)
	if err != nil || !reflect.DeepEqual(account, Account{Funding: "9000", Event: "700", Frozen: "300", Open: 3, Credited: true, SettlementCursor: "0"}) {
		t.Fatalf("account %+v, %v", account, err)
	}
	admin, err := s.Admin(ctx)
	if err != nil || admin.Reserve != "99754.6" || admin.Reserved != "245.4" {
		t.Fatalf("reserve %+v, %v", admin, err)
	}
	_, err = s.Transfer(ctx, 1, "transfer-back", "to_funding", "701")
	requireEventError(t, err, "event_insufficient_balance")
	if _, err := s.Transfer(ctx, 1, "transfer-back", "to_funding", "700"); err != nil {
		t.Fatal(err)
	}
	second, err := s.Orders(ctx, 2, 0, "", "")
	if err != nil || len(second.Items) != 0 {
		t.Fatalf("another wallet's orders %+v, %v", second, err)
	}
	ledger, err := s.Ledger(ctx, 1, 0)
	if err != nil || len(ledger.Items) != 6 || ledger.Items[0].Kind != "to_funding" {
		t.Fatalf("ledger %+v, %v", ledger, err)
	}
	if _, err := db.Exec("UPDATE event_postings SET amount=amount+1"); err == nil {
		t.Fatal("posted ledger allowed mutation")
	}
	if _, err := s.Transfer(ctx, 2, "second-transfer", "to_event", "100"); err != nil {
		t.Fatal(err)
	}
	if err := s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var journal int64
		if err := tx.QueryRowContext(ctx, "INSERT INTO event_journals(kind) VALUES ('to_funding') RETURNING id").Scan(&journal); err != nil {
			return err
		}
		return post(ctx, tx, journal, "reserve", "issuance", 99700*micro, "")
	}); err != nil {
		t.Fatal(err)
	}
	_, err = s.fillTestOrder(ctx, 2, "second-order", intent)
	requireEventError(t, err, "event_insufficient_reserve")
	account, err = s.Account(ctx, 2)
	if err != nil || account.Event != "100" || account.Frozen != "0" || account.Open != 0 {
		t.Fatalf("reserve shortage left partial order %+v, %v", account, err)
	}
	assertReconciled(t, db)
}

func TestEventOrderLimitsAreIndependentBySymbolAndDuration(t *testing.T) {
	db := eventTestDB(t)
	s := New(db)
	ctx := context.Background()
	current, err := policy(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	current.MaxOpenBySymbol["BTC"] = 2
	for i := range current.Markets {
		if current.Markets[i].Seconds == 300 {
			current.Markets[i].MaxOpen = 1
		}
	}
	next, err := s.Publish(ctx, current.Revision, current.Rules, func(context.Context, *sql.Tx, int64) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Credit(ctx, 1, "scope-credit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 1, "scope-funding", "to_event", "500"); err != nil {
		t.Fatal(err)
	}
	feed := eventFeed(t, db)
	eventPrice(t, db, feed, "60000")
	eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price) VALUES ($1,'ETH',3500)`, feed)

	for _, attempt := range []struct {
		key, symbol, problem string
		seconds              int
	}{
		{"btc-5-open", "BTC", "", 300},
		{"btc-5-full", "BTC", "event_duration_order_limit", 300},
		{"btc-60-open", "BTC", "", 3600},
		{"btc-total-full", "BTC", "event_symbol_order_limit", 600},
		{"eth-5-open", "ETH", "", 300},
		{"eth-5-full", "ETH", "event_duration_order_limit", 300},
		{"eth-60-unavailable", "ETH", "event_orders_paused", 3600},
	} {
		_, err := s.fillTestOrder(ctx, 1, attempt.key, Intent{
			Symbol: attempt.symbol, Seconds: attempt.seconds, Direction: "up", Amount: "5", Revision: next.Revision,
		})
		if attempt.problem != "" {
			requireEventError(t, err, attempt.problem)
		} else if err != nil {
			t.Fatalf("%s: %v", attempt.key, err)
		}
	}
	account, err := s.Account(ctx, 1)
	if err != nil || account.Open != 3 || account.Frozen != "15" {
		t.Fatalf("unexpected account %+v, %v", account, err)
	}
}

func TestCommodityEventsCanBePausedWithoutInterruptingSettlement(t *testing.T) {
	db := eventTestDB(t)
	ctx := context.Background()
	s := New(db)
	// Recreate the two constraints from the schema in existing installations.
	eventExec(t, db, `ALTER TABLE event_prices DROP CONSTRAINT event_prices_symbol_fkey,
		ADD CHECK (symbol IN ('BTC', 'ETH'));
		ALTER TABLE event_orders DROP CONSTRAINT event_orders_symbol_fkey,
		ADD CHECK (symbol IN ('BTC', 'ETH'))`)
	feed := eventFeed(t, db)
	eventPrice(t, db, feed, "60000")
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err := Migrate(ctx, tx); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	state, err := s.Markets(ctx)
	if err != nil || state.Revision != 1 || state.Quotes["BTC"].Price != "60000" || len(state.Assets) != 5 {
		t.Fatalf("existing policy or quotes changed: %+v, %v", state, err)
	}
	if _, err := s.Credit(ctx, 1, "commodity-credit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 1, "commodity-transfer", "to_event", "50"); err != nil {
		t.Fatal(err)
	}
	settings := state.Rules
	settings.EnabledBySymbol = map[string]bool{"BTC": true, "ETH": true, "GOLD": true, "SILVER": true, "CL": true}
	for _, symbol := range []string{"GOLD", "SILVER", "CL"} {
		settings.MaxOpenBySymbol[symbol] = 5
		settings.Markets = append(settings.Markets, Market{Symbol: symbol, Seconds: 60, Enabled: true, MaxOpen: 2,
			ProfitBps: 8200, MinAmount: "3", MaxAmount: "100"})
	}
	audit := func(context.Context, *sql.Tx, int64) error { return nil }
	published, err := s.Publish(ctx, state.Revision, settings, audit)
	if err != nil {
		t.Fatal(err)
	}
	intent := Intent{Symbol: "GOLD", Seconds: 60, Direction: "up", Amount: "5", Revision: published.Revision}
	_, err = s.fillTestOrder(ctx, 1, "commodity-order", intent)
	requireEventError(t, err, "event_quote_unavailable")
	eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price) VALUES ($1,'GOLD',3520.7),($1,'SILVER',40.927),($1,'CL',83.623)`, feed)
	state, err = s.Markets(ctx)
	if err != nil || state.Quotes["SILVER"].Price != "40.927" || state.Quotes["CL"].Price != "83.623" {
		t.Fatalf("commodity quotes %+v, %v", state.Quotes, err)
	}
	order, err := s.fillTestOrder(ctx, 1, "commodity-order", intent)
	if err != nil {
		t.Fatal(err)
	}
	published.EnabledBySymbol["GOLD"] = false
	paused, err := s.Publish(ctx, published.Revision, published.Rules, audit)
	if err != nil {
		t.Fatal(err)
	}
	intent.Revision = paused.Revision
	_, err = s.fillTestOrder(ctx, 1, "commodity-paused", intent)
	requireEventError(t, err, "event_orders_paused")

	expiry := time.Now().Add(-2 * time.Second).UTC().Truncate(time.Microsecond)
	eventExec(t, db, "UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1", order.OrderID, expiry.Add(-time.Minute), expiry)
	eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'GOLD',3521.1,$2),($1,'GOLD',3521.2,$3)`,
		feed, expiry.Add(-time.Second), expiry.Add(time.Second))
	if found, err := s.settleOne(ctx); err != nil || !found {
		t.Fatalf("settle paused gold order, found=%v, err=%v", found, err)
	}
	page, err := s.Orders(ctx, 1, 0, "", "closed")
	if err != nil || len(page.Items) != 1 || page.Items[0].Outcome != "win" || page.Items[0].Symbol != "GOLD" {
		t.Fatalf("settled gold order %+v, %v", page, err)
	}
	if bars, err := s.Chart(ctx, "GOLD", 60, time.Time{}, 100); err != nil || len(bars) == 0 {
		t.Fatalf("paused gold history %+v, %v", bars, err)
	}
	assertReconciled(t, db)
}

func TestEventOrderLocksTheSelectedDirectionRate(t *testing.T) {
	db := eventTestDB(t)
	s := New(db)
	ctx := context.Background()
	if _, err := s.Credit(ctx, 1, "side-credit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 1, "side-transfer", "to_event", "200"); err != nil {
		t.Fatal(err)
	}
	settings, err := policy(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	for i := range settings.Markets {
		settings.Markets[i].UpProfitBps = 8200
		settings.Markets[i].DownProfitBps = 8000
	}
	next, err := s.Publish(ctx, settings.Revision, settings.Rules, func(context.Context, *sql.Tx, int64) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	quote := eventPrice(t, db, eventFeed(t, db), "60000.25")
	for _, direction := range []string{"up", "down"} {
		intent := Intent{Symbol: "BTC", Seconds: 300, Direction: direction, Amount: "100", QuoteID: quote, Revision: next.Revision}
		if _, err := s.fillTestOrder(ctx, 1, "direction-"+direction, intent); err != nil {
			t.Fatal(err)
		}
	}
	page, err := s.Orders(ctx, 1, 0, "", "open")
	if err != nil || len(page.Items) != 2 || page.Items[0].ProfitBps != 8000 || page.Items[1].ProfitBps != 8200 {
		t.Fatalf("direction rates %+v, %v", page, err)
	}
	state, err := s.Admin(ctx)
	if err != nil || state.Reserved != "162" {
		t.Fatalf("reserves %+v, %v", state, err)
	}
	assertReconciled(t, db)
}

func TestEventSettlementAfterRuleChangeAndOutage(t *testing.T) {
	cases := []struct {
		name, close, direction, result, payout, event, reserve string
		splitFeed                                              bool
	}{
		{"up wins", "60001", "up", "win", "181.8", "181.8", "99918.2", false},
		{"down wins", "59999", "down", "win", "181.8", "181.8", "99918.2", false},
		{"intraperiod rise but expiry loss", "59999", "up", "loss", "0", "0", "100100", false},
		{"identical prices", "60000.0000", "up", "tie", "100", "100", "100000", false},
		{"connection changed at expiry", "60001", "up", "void", "100", "100", "100000", true},
	}
	for _, scenario := range cases {
		t.Run(scenario.name, func(t *testing.T) {
			db := eventTestDB(t)
			s := New(db)
			ctx := context.Background()
			if _, err := s.Credit(ctx, 1, "credit-first"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.Transfer(ctx, 1, "transfer-first", "to_event", "100"); err != nil {
				t.Fatal(err)
			}
			feed := eventFeed(t, db)
			quote := eventPrice(t, db, feed, "60000")
			intent := Intent{Symbol: "BTC", Seconds: 300, Direction: scenario.direction, Amount: "100", QuoteID: quote, Revision: 1}
			order, err := s.fillTestOrder(ctx, 1, "open-order", intent)
			if err != nil {
				t.Fatal(err)
			}
			rules, err := policy(ctx, db)
			if err != nil {
				t.Fatal(err)
			}
			rules.Enabled = false
			for i := range rules.Markets {
				rules.Markets[i].UpProfitBps = 8200
				rules.Markets[i].DownProfitBps = 8000
			}
			audit := func(context.Context, *sql.Tx, int64) error { return nil }
			if _, err := s.Publish(ctx, 1, rules.Rules, audit); err != nil {
				t.Fatal(err)
			}
			_, err = s.Publish(ctx, 1, rules.Rules, audit)
			requireEventError(t, err, "event_rules_changed")
			intent.Revision = 2
			_, err = s.fillTestOrder(ctx, 1, "paused-order", intent)
			requireEventError(t, err, "event_orders_paused")

			expiry := time.Now().UTC().Add(-3 * time.Second)
			eventExec(t, db, `UPDATE event_orders SET accepted_at=$2,expires_at=$3,next_attempt_at=$3 WHERE id=$1`,
				order.OrderID, expiry.Add(-5*time.Minute), expiry)
			eventExec(t, db, "UPDATE event_prices SET observed_at=$2 WHERE id=$1", quote, expiry.Add(-5*time.Minute-time.Second))
			eventExec(t, db, `INSERT INTO event_prices(feed_id,symbol,price,observed_at)
				VALUES ($1,'BTC','60002',$2),($1,'BTC',$3,$4)`, feed, expiry.Add(-4*time.Second), scenario.close, expiry)
			following := feed
			if scenario.splitFeed {
				following = eventFeed(t, db)
			}
			eventExec(t, db, "INSERT INTO event_prices(feed_id,symbol,price,observed_at) VALUES ($1,'BTC','60009',$2)", following, expiry.Add(time.Second))
			if scenario.splitFeed {
				if pending, err := s.settleOne(ctx); err != nil || !pending {
					t.Fatalf("settlement retry=%v, %v", pending, err)
				}
				before, err := s.Account(ctx, 1)
				if err != nil || before.Open != 1 || before.Frozen != "100" {
					t.Fatalf("settled before evidence deadline %+v, %v", before, err)
				}
				eventExec(t, db, `UPDATE event_orders SET accepted_at=accepted_at-interval '40 seconds',
					expires_at=expires_at-interval '40 seconds',next_attempt_at=next_attempt_at-interval '40 seconds' WHERE id=$1`, order.OrderID)
				eventExec(t, db, "UPDATE event_prices SET observed_at=observed_at-interval '40 seconds'")
			}

			results := make(chan error, 2)
			for range 2 {
				go func() { _, err := s.settleOne(ctx); results <- err }()
			}
			for range 2 {
				if err := <-results; err != nil {
					t.Fatal(err)
				}
			}
			history, err := s.Orders(ctx, 1, 0, "", "closed")
			if err != nil || len(history.Items) != 1 {
				t.Fatalf("history %+v, %v", history, err)
			}
			got := history.Items[0]
			if got.Revision != 1 || got.ProfitBps != 8180 || got.Outcome != scenario.result || got.Payout == nil || *got.Payout != scenario.payout {
				t.Fatalf("incorrect verdict %+v", got)
			}
			if scenario.splitFeed {
				if got.Reason == nil || got.ClosePrice != nil {
					t.Fatalf("void evidence %+v", got)
				}
			} else if got.CloseObservedAt == nil || !got.ExpiresAt.Equal(*got.CloseObservedAt) || got.NextObservedAt == nil {
				t.Fatalf("incorrect expiry evidence %+v", got)
			}
			account, err := s.Account(ctx, 1)
			if err != nil || account.Event != scenario.event || account.Frozen != "0" || account.Open != 0 {
				t.Fatalf("account %+v, %v", account, err)
			}
			admin, err := s.Admin(ctx)
			if err != nil || admin.Reserve != scenario.reserve || admin.Reserved != "0" {
				t.Fatalf("reserve %+v, %v", admin, err)
			}
			ledger, err := s.Ledger(ctx, 1, 0)
			if err != nil || len(ledger.Items) != 4 || ledger.Items[0].Kind != "settlement" {
				t.Fatalf("ledger %+v, %v", ledger, err)
			}
			assertReconciled(t, db)
		})
	}
}
func (s *Service) fillTestOrder(ctx context.Context, user int64, key string, intent Intent) (Receipt, error) {
	stake, payload, err := normalizeIntent(&intent)
	if err != nil {
		return Receipt{}, err
	}
	return s.userChange(ctx, user, key, "order", payload, func(tx *sql.Tx, revision int64) (int64, error) {
		market, err := s.admitOrder(ctx, tx, user, stake, revision, 0, intent)
		if err != nil {
			return 0, err
		}
		var sample int64
		var accepted time.Time
		err = tx.QueryRowContext(ctx, `SELECT latest.id,statement_timestamp()
			FROM (`+currentPrice+`) latest`, intent.Symbol).Scan(&sample, &accepted)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, conflict("event_quote_unavailable")
		}
		if err != nil {
			return 0, err
		}
		return fillOrder(ctx, tx, user, stake, revision, sample, accepted, key, payload, intent, market)
	})
}
