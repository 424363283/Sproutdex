package events

import (
	"context"
	"time"
)

type OrderFilter struct {
	Lookup, Status string
	From, Until    time.Time
}

const orderConditions = `($1='' OR o.id::text=$1 OR u.address=$1)
	AND ($2='' OR ($2='open' AND o.outcome IS NULL) OR ($2='closed' AND o.outcome IS NOT NULL))
	AND o.accepted_at >= coalesce($3::timestamptz, '-infinity')
	AND o.accepted_at < coalesce($4::timestamptz, 'infinity')`

func (f OrderFilter) args() []any {
	var start, end any
	if !f.From.IsZero() {
		start = f.From
	}
	if !f.Until.IsZero() {
		end = f.Until
	}
	return []any{f.Lookup, f.Status, start, end}
}

type OrderTotals struct {
	Orders int64  `json:"orders"`
	Open   int64  `json:"open"`
	Wins   int64  `json:"wins"`
	Losses int64  `json:"losses"`
	Ties   int64  `json:"ties"`
	Voids  int64  `json:"voids"`
	Staked string `json:"staked"`
	Net    string `json:"net"`
}

const orderTotalsSQL = `count(*), count(*) FILTER (WHERE o.outcome IS NULL),
	count(*) FILTER (WHERE o.outcome='win'), count(*) FILTER (WHERE o.outcome='loss'),
	count(*) FILTER (WHERE o.outcome='tie'), count(*) FILTER (WHERE o.outcome='void'),
	trim_scale(coalesce(sum(o.stake),0)/1000000::numeric)::text,
	trim_scale(coalesce(sum(o.payout-o.stake),0)/1000000::numeric)::text`

func (t *OrderTotals) scan() []any {
	return []any{&t.Orders, &t.Open, &t.Wins, &t.Losses, &t.Ties, &t.Voids, &t.Staked, &t.Net}
}

func (s *Service) WalletOrderTotals(ctx context.Context, user int64) (OrderTotals, error) {
	var result OrderTotals
	err := s.db.QueryRowContext(ctx, `SELECT `+orderTotalsSQL+` FROM event_orders o WHERE o.user_id=$1`, user).
		Scan(result.scan()...)
	return result, err
}

type OrderSummary struct {
	OrderTotals
	Wallets int64  `json:"wallets"`
	From    string `json:"from,omitempty"`
	Through string `json:"through,omitempty"`
}

func (s *Service) OrderSummary(ctx context.Context, filter OrderFilter) (OrderSummary, error) {
	var result OrderSummary
	if !filter.From.IsZero() && !filter.Until.IsZero() {
		result.From = filter.From.Format(time.DateOnly)
		result.Through = filter.Until.AddDate(0, 0, -1).Format(time.DateOnly)
	}
	err := s.db.QueryRowContext(ctx, `SELECT `+orderTotalsSQL+`,count(DISTINCT u.address)
		FROM event_orders o JOIN wallet_users u ON u.id=o.user_id WHERE `+orderConditions, filter.args()...).
		Scan(append(result.OrderTotals.scan(), &result.Wallets)...)
	return result, err
}

type OrderWalletTotals struct {
	OrderTotals
	Address string `json:"address"`
}

func (s *Service) OrderWalletTotals(ctx context.Context, filter OrderFilter, after string) (Page[OrderWalletTotals], error) {
	page := Page[OrderWalletTotals]{Items: make([]OrderWalletTotals, 0)}
	rows, err := s.db.QueryContext(ctx, `SELECT `+orderTotalsSQL+`,u.address
		FROM event_orders o JOIN wallet_users u ON u.id=o.user_id WHERE `+orderConditions+`
		AND u.address>$5 GROUP BY u.address ORDER BY u.address LIMIT $6`, append(filter.args(), after, pageSize+1)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].Address
			break
		}
		var row OrderWalletTotals
		if err := rows.Scan(append(row.OrderTotals.scan(), &row.Address)...); err != nil {
			return page, err
		}
		page.Items = append(page.Items, row)
	}
	return page, rows.Err()
}

type PlatformPnLDay struct {
	Date       string `json:"date"`
	Net        string `json:"net"`
	Cumulative string `json:"cumulative"`
}

type PlatformPnL struct {
	Net           string           `json:"net"`
	SettledOrders int64            `json:"settledOrders"`
	Days          []PlatformPnLDay `json:"days"`
}

func (s *Service) PlatformPnL(ctx context.Context, asOf time.Time) (PlatformPnL, error) {
	const days = 30
	result := PlatformPnL{Net: "0", Days: make([]PlatformPnLDay, 0, days)}
	from := asOf.AddDate(0, 0, 1-days).Format(time.DateOnly)
	rows, err := s.db.QueryContext(ctx, `WITH changes AS (
		SELECT CASE WHEN settled_at >= ($1::date::timestamp AT TIME ZONE interval '+08:00')
			THEN (settled_at AT TIME ZONE interval '+08:00')::date END AS day,
			sum(stake-payout) AS net, count(*) AS orders
		FROM event_orders WHERE settled_at <= $3 GROUP BY 1
	), opening AS (
		SELECT coalesce(sum(net),0) AS net, coalesce(sum(orders),0) AS orders FROM changes WHERE day IS NULL
	), dates AS (
		SELECT day::date FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') AS day
	)
	SELECT to_char(d.day,'YYYY-MM-DD'), trim_scale(coalesce(c.net,0)/1000000::numeric)::text,
		trim_scale((o.net + sum(coalesce(c.net,0)) OVER (ORDER BY d.day))/1000000::numeric)::text,
		o.orders + sum(coalesce(c.orders,0)) OVER ()
	FROM dates d CROSS JOIN opening o LEFT JOIN changes c USING (day) ORDER BY d.day`, from, asOf.Format(time.DateOnly), asOf)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var day PlatformPnLDay
		if err := rows.Scan(&day.Date, &day.Net, &day.Cumulative, &result.SettledOrders); err != nil {
			return result, err
		}
		result.Days = append(result.Days, day)
		result.Net = day.Cumulative
	}
	return result, rows.Err()
}
