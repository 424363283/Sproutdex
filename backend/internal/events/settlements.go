package events

import (
	"context"
	"database/sql"
	"strconv"
)

type WinMilestone struct {
	SettlementID string `json:"settlementId"`
	Symbol       string `json:"symbol"`
	Wins         int    `json:"wins"`
}

type SettlementProgress struct {
	Cursor     string         `json:"cursor"`
	WinStreak  int            `json:"winStreak"`
	Milestones []WinMilestone `json:"milestones"`
	More       bool           `json:"more"`
}

// WinStreaks follow the order in which settlement journals commit. An order's
// entry ID can be older than orders that have already reached settlement.
func (s *Service) WinStreaks(ctx context.Context, user, after int64) (SettlementProgress, error) {
	result := SettlementProgress{Cursor: strconv.FormatInt(after, 10), Milestones: []WinMilestone{}}
	rows, err := s.db.QueryContext(ctx, `WITH previous_loss AS (
		SELECT j.id FROM event_journals j JOIN event_orders o ON o.id=j.order_id
		WHERE j.user_id=$1 AND j.kind='settlement' AND j.id<=$2 AND o.outcome='loss'
		ORDER BY j.id DESC LIMIT 1
	), baseline AS (
		SELECT count(*) AS wins FROM event_journals j JOIN event_orders o ON o.id=j.order_id
		WHERE j.user_id=$1 AND j.kind='settlement' AND j.id BETWEEN
			coalesce((SELECT id FROM previous_loss),0)+1 AND $2 AND o.outcome='win'
	), settlements AS (
		SELECT j.id,o.symbol,o.outcome FROM event_journals j JOIN event_orders o ON o.id=j.order_id
		WHERE j.user_id=$1 AND j.kind='settlement' AND j.id>$2 ORDER BY j.id LIMIT $3
	)
	SELECT b.wins,s.id::text,s.symbol,s.outcome
	FROM baseline b LEFT JOIN settlements s ON true ORDER BY s.id`, user, after, pageSize+1)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for index := 0; rows.Next(); index++ {
		if index == pageSize {
			result.More = true
			break
		}
		var baseline int
		var cursor, symbol, outcome sql.NullString
		if err := rows.Scan(&baseline, &cursor, &symbol, &outcome); err != nil {
			return result, err
		}
		if index == 0 {
			result.WinStreak = baseline
		}
		if !cursor.Valid {
			break
		}
		result.Cursor = cursor.String
		switch outcome.String {
		case "loss":
			result.WinStreak = 0
		case "win":
			result.WinStreak++
			if wins := result.WinStreak; wins == 3 || wins == 5 || wins >= 10 {
				result.Milestones = append(result.Milestones, WinMilestone{cursor.String, symbol.String, wins})
			}
		}
	}
	return result, rows.Err()
}
