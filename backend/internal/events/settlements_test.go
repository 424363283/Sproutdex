package events

import (
	"context"
	"reflect"
	"strconv"
	"testing"
)

func TestWinStreaksFollowJournalOrderAndPreserveEveryMilestone(t *testing.T) {
	ctx := context.Background()
	db := eventTestDB(t)
	service := New(db)
	price := eventPrice(t, db, eventFeed(t, db), "60000")
	outcomes := []string{"win", "win", "tie", "win", "win", "win", "void", "win", "win", "win", "win", "win", "win", "win", "loss"}
	for range 53 {
		outcomes = append(outcomes, "win")
	}
	orderIDs := make([]int64, len(outcomes))
	// Allocate IDs backwards to model long-duration orders settling after orders placed later.
	for i := len(outcomes) - 1; i >= 0; i-- {
		if err := db.QueryRow(`INSERT INTO event_orders(user_id,revision,symbol,direction,stake,profit,profit_bps,entry_sample,
			accepted_at,expires_at,next_attempt_at,outcome,settled_at,payout)
			VALUES (1,1,'BTC','up',1000000,850000,8500,$1,now()-interval '5 minutes',now(),now(),$2,now(),
				CASE $2 WHEN 'win' THEN 1850000 WHEN 'loss' THEN 0 ELSE 1000000 END) RETURNING id`, price, outcomes[i]).Scan(&orderIDs[i]); err != nil {
			t.Fatal(err)
		}
	}
	var baseline int64
	for i, id := range orderIDs {
		if i == 1 {
			if err := db.QueryRow(`INSERT INTO event_journals(user_id,kind,order_id) VALUES (1,'settlement',$1) RETURNING id`, id).Scan(&baseline); err != nil {
				t.Fatal(err)
			}
			continue
		}
		eventExec(t, db, `INSERT INTO event_journals(user_id,kind,order_id) VALUES (1,'settlement',$1)`, id)
	}

	project := func(cursor int64) SettlementProgress {
		t.Helper()
		progress, err := service.WinStreaks(ctx, 1, cursor)
		if err != nil {
			t.Fatal(err)
		}
		return progress
	}
	readCursor := func(raw string) int64 {
		t.Helper()
		cursor, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return cursor
	}
	first := project(baseline)
	second := project(readCursor(first.Cursor))
	if !first.More || second.More || second.WinStreak != 53 {
		t.Fatalf("unexpected page boundaries: first=%+v second=%+v", first, second)
	}
	var milestones []int
	for _, milestone := range append(first.Milestones, second.Milestones...) {
		if milestone.Symbol != "BTC" || milestone.SettlementID == "" {
			t.Fatalf("incomplete milestone: %+v", milestone)
		}
		milestones = append(milestones, milestone.Wins)
	}
	expected := []int{3, 5, 10, 11, 12, 3, 5}
	for wins := 10; wins <= 53; wins++ {
		expected = append(expected, wins)
	}
	if !reflect.DeepEqual(milestones, expected) {
		t.Fatalf("milestones=%v, want %v", milestones, expected)
	}
	account, err := service.Account(ctx, 1)
	if err != nil || account.SettlementCursor != second.Cursor {
		t.Fatalf("account snapshot did not expose the settlement cursor: %+v, %v", account, err)
	}
	initialView := project(readCursor(account.SettlementCursor))
	if initialView.WinStreak != 53 || len(initialView.Milestones) != 0 {
		t.Fatalf("initial view replayed history: %+v", initialView)
	}
	other, err := service.WinStreaks(ctx, 2, 0)
	if err != nil || other.Cursor != "0" || other.WinStreak != 0 || len(other.Milestones) != 0 {
		t.Fatalf("another wallet got settlement data: %+v, %v", other, err)
	}
}
