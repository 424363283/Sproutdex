package events

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

const hourSeconds = 3600

var eventDurations = []int{60, 180, 300, 600, 900, 1800, hourSeconds}

// Period-specific call and put rates in the supplied schedule are equal for these assets.
var referencePayouts = map[string]map[int]int{
	"BTC":    {180: 8080, 300: 8180, 600: 8280, 900: 8380, 1800: 8530, hourSeconds: 8530},
	"ETH":    {180: 8000, 300: 8080, 600: 8080, 1800: 8500},
	"GOLD":   {180: 8380, 300: 8380, 600: 8380, 1800: 8380},
	"SILVER": {180: 8300, 300: 8500, 600: 8500, 1800: 8500},
	"CL":     {180: 8280, 300: 8380, 600: 8380, 900: 8380},
}

func maxProfitBps(seconds int) int {
	if seconds == hourSeconds {
		return 8500
	}
	return 8200
}

func defaultProfitBps(symbol string, seconds int) int {
	if rate := referencePayouts[symbol][seconds]; rate != 0 {
		return min(rate, maxProfitBps(seconds))
	}
	if seconds == hourSeconds {
		return maxProfitBps(seconds)
	}
	return 8000
}

type PayoutSchedule struct {
	MaxBps     int            `json:"maxBps"`
	DefaultBps map[string]int `json:"defaultBps"`
}

func payoutSchedule() map[int]PayoutSchedule {
	schedule := make(map[int]PayoutSchedule, len(eventDurations))
	for _, seconds := range eventDurations {
		defaults := make(map[string]int, len(eventAssets))
		for _, asset := range eventAssets {
			defaults[asset.Symbol] = defaultProfitBps(asset.Symbol, seconds)
		}
		schedule[seconds] = PayoutSchedule{MaxBps: maxProfitBps(seconds), DefaultBps: defaults}
	}
	return schedule
}

func seedEventRules(ctx context.Context, tx *sql.Tx, enabled bool) error {
	rules := Rules{
		Enabled:         enabled,
		MaxOpenBySymbol: map[string]int{"BTC": 16, "ETH": 9},
		Markets: []Market{
			{Symbol: "BTC", Seconds: 180, MaxAmount: "400", MaxOpen: 4},
			{Symbol: "BTC", Seconds: 300, MaxAmount: "2400", MaxOpen: 8},
			{Symbol: "BTC", Seconds: 600, MaxAmount: "1200", MaxOpen: 4},
			{Symbol: "BTC", Seconds: 900, MaxAmount: "800", MaxOpen: 3},
			{Symbol: "BTC", Seconds: 1800, MaxAmount: "400", MaxOpen: 1},
			{Symbol: "BTC", Seconds: hourSeconds, MaxAmount: "400", MaxOpen: 1},
			{Symbol: "ETH", Seconds: 180, MaxAmount: "400", MaxOpen: 4},
			{Symbol: "ETH", Seconds: 300, MaxAmount: "400", MaxOpen: 4},
			{Symbol: "ETH", Seconds: 600, MaxAmount: "300", MaxOpen: 4},
			{Symbol: "ETH", Seconds: 1800, MaxAmount: "100", MaxOpen: 1},
		},
	}
	for i := range rules.Markets {
		market := &rules.Markets[i]
		market.Enabled = true
		market.MinAmount = "3"
		market.ProfitBps = defaultProfitBps(market.Symbol, market.Seconds)
	}
	raw, err := json.Marshal(rules)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO event_rules(revision,settings) VALUES (1,$1::jsonb)", string(raw)); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO event_control(id,revision,payout_defaults_applied) VALUES (1,1,true)")
	return err
}

func migratePayoutRules(ctx context.Context, tx *sql.Tx, enabledByDefault bool) error {
	if _, err := tx.ExecContext(ctx, `ALTER TABLE event_control
		ADD COLUMN IF NOT EXISTS payout_defaults_applied boolean NOT NULL DEFAULT false`); err != nil {
		return err
	}
	var revision int64
	var applied bool
	err := tx.QueryRowContext(ctx, `SELECT revision,payout_defaults_applied FROM event_control WHERE id=1 FOR UPDATE`).Scan(&revision, &applied)
	if errors.Is(err, sql.ErrNoRows) {
		return seedEventRules(ctx, tx, enabledByDefault)
	}
	if err != nil || applied {
		return err
	}
	current, err := policy(ctx, tx)
	if err != nil {
		return err
	}
	changed := false
	for i := range current.Markets {
		market := &current.Markets[i]
		rate := defaultProfitBps(market.Symbol, market.Seconds)
		if market.rateFor("up") != rate || market.rateFor("down") != rate || market.ProfitBps > maxProfitBps(market.Seconds) {
			market.ProfitBps, market.UpProfitBps, market.DownProfitBps = rate, 0, 0
			changed = true
		}
	}
	if changed {
		// Publish a new revision so previously accepted orders keep their original policy and payout.
		raw, err := json.Marshal(current.Markets)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO event_rules(revision,settings)
			SELECT revision+1,jsonb_set(settings,'{markets}',$2::jsonb) FROM event_rules WHERE revision=$1`, revision, string(raw)); err != nil {
			return err
		}
		revision++
	}
	_, err = tx.ExecContext(ctx, "UPDATE event_control SET revision=$1,payout_defaults_applied=true WHERE id=1", revision)
	return err
}
