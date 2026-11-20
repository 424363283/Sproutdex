package events

import (
	"context"
	"time"
)

type Bar struct {
	Time  time.Time `json:"time"`
	Open  string    `json:"open"`
	High  string    `json:"high"`
	Low   string    `json:"low"`
	Close string    `json:"close"`
}

func (s *Service) Chart(ctx context.Context, symbol string, seconds int, until time.Time, limit int) ([]Bar, error) {
	switch seconds {
	case 15, 60, 300, 900, 3600, 14400, 86400:
	default:
		return nil, invalid("invalid_event_chart")
	}
	if !symbolValid(symbol) || limit < 1 || limit > 1000 {
		return nil, invalid("invalid_event_chart")
	}
	// Build the chart from the same persisted samples consulted for settlement.
	// Empty buckets stay empty so a feed interruption is visible in the chart.
	var end any
	if !until.IsZero() {
		end = until
	}
	rows, err := s.db.QueryContext(ctx, `WITH chart AS (
		SELECT $2::integer*interval '1 second' AS stride, TIMESTAMPTZ '1970-01-01 00:00:00+00' AS origin,
			least(coalesce($3::timestamptz,statement_timestamp()),statement_timestamp()) AS until
	)
	SELECT date_bin(chart.stride,p.observed_at,chart.origin) AS bucket,
		(array_agg(p.price ORDER BY p.observed_at,p.id))[1]::text,
		max(p.price)::text,min(p.price)::text,
		(array_agg(p.price ORDER BY p.observed_at DESC,p.id DESC))[1]::text
	FROM event_prices p CROSS JOIN chart
	WHERE p.symbol=$1
		AND p.observed_at>=date_bin(chart.stride,chart.until,chart.origin)-chart.stride*($4::integer-1)
		AND p.observed_at<=chart.until
	GROUP BY bucket ORDER BY bucket`, symbol, seconds, end, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	bars := make([]Bar, 0)
	for rows.Next() {
		var bar Bar
		if err := rows.Scan(&bar.Time, &bar.Open, &bar.High, &bar.Low, &bar.Close); err != nil {
			return nil, err
		}
		bars = append(bars, bar)
	}
	return bars, rows.Err()
}
