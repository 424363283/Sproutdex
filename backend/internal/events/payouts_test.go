package events

import (
	"context"
	"database/sql"
	"encoding/json"
	"reflect"
	"testing"
)

func TestEventPayoutLimits(t *testing.T) {
	rules := Rules{MaxOpen: 3, Markets: []Market{
		{Symbol: "BTC", Seconds: 1800, ProfitBps: 8200, MinAmount: "1", MaxAmount: "100"},
		{Symbol: "ETH", Seconds: 3600, ProfitBps: 8500, MinAmount: "1", MaxAmount: "100"},
	}}
	if !rules.valid() {
		t.Fatal("rules at the payout limits must be accepted")
	}
	for i, over := range []int{8201, 8501} {
		market := &rules.Markets[i]
		original := *market
		for _, rate := range []*int{&market.ProfitBps, &market.UpProfitBps, &market.DownProfitBps} {
			*rate = over
			if rules.valid() {
				t.Fatalf("accepted payout %d for a %d-second market", over, market.Seconds)
			}
			*market = original
		}
	}
}

func TestPayoutDefaultsMigrationPreservesOrdersAndSettings(t *testing.T) {
	db := eventTestDB(t)
	ctx := context.Background()
	s := New(db)
	old, err := policy(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	old.MaxOpenBySymbol["BTC"] = 20
	market := &old.Markets[1]
	market.MinAmount, market.MaxAmount, market.MaxOpen = "1", "900", 7
	market.ProfitBps, market.UpProfitBps, market.DownProfitBps = 8500, 7900, 8600
	old.Markets[2].Enabled = false
	oldSettings, err := json.Marshal(old.Rules)
	if err != nil {
		t.Fatal(err)
	}
	eventExec(t, db, "UPDATE event_rules SET settings=$1::jsonb WHERE revision=1", string(oldSettings))
	eventExec(t, db, "ALTER TABLE event_control DROP COLUMN payout_defaults_applied")
	if _, err := s.Credit(ctx, 1, "legacy-payout-credit"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Transfer(ctx, 1, "legacy-payout-funding", "to_event", "100"); err != nil {
		t.Fatal(err)
	}
	eventPrice(t, db, eventFeed(t, db), "60000")
	if _, err := s.fillTestOrder(ctx, 1, "legacy-payout-order", Intent{Symbol: "BTC", Seconds: 300, Direction: "down", Amount: "100", Revision: 1}); err != nil {
		t.Fatal(err)
	}
	migrate := func() {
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
	}
	migrate()
	migrate()
	current, err := s.Admin(ctx)
	if err != nil || current.Revision != 2 || current.Payouts[60].DefaultBps["BTC"] != 8000 ||
		current.Payouts[3600].DefaultBps["BTC"] != 8500 || current.Reserved != "86" {
		t.Fatalf("migrated state %+v, %v", current, err)
	}
	expected := old.Rules
	for i := range expected.Markets {
		row := &expected.Markets[i]
		row.ProfitBps, row.UpProfitBps, row.DownProfitBps = defaultProfitBps(row.Symbol, row.Seconds), 0, 0
	}
	if !reflect.DeepEqual(current.Rules, expected) || current.Markets[1].ProfitBps != 8180 || current.Markets[2].ProfitBps != 8200 {
		t.Fatalf("payout migration changed other settings or loaded incorrect rates: %+v", current.Rules)
	}
	orders, err := s.Orders(ctx, 1, 0, "", "open")
	if err != nil || len(orders.Items) != 1 || orders.Items[0].ProfitBps != 8600 || orders.Items[0].Revision != 1 {
		t.Fatalf("existing order lost its original payout: %+v, %v", orders, err)
	}
	var preserved bool
	if err := db.QueryRow("SELECT settings=$1::jsonb FROM event_rules WHERE revision=1", string(oldSettings)).Scan(&preserved); err != nil || !preserved {
		t.Fatalf("historical policy changed: %v", err)
	}
	current.Markets[1].UpProfitBps = 8100
	if _, err := s.Publish(ctx, current.Revision, current.Rules, func(context.Context, *sql.Tx, int64) error { return nil }); err != nil {
		t.Fatal(err)
	}
	migrate()
	current, err = s.Admin(ctx)
	if err != nil || current.Revision != 3 || current.Markets[1].UpProfitBps != 8100 {
		t.Fatalf("restart overwrote a published rule: %+v, %v", current.Policy, err)
	}
}
