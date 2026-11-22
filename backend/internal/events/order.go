package events

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

type Intent struct {
	Symbol          string `json:"symbol"`
	Seconds         int    `json:"seconds"`
	Direction       string `json:"direction"`
	Amount          string `json:"amount"`
	QuoteID         string `json:"quoteId,omitempty"`
	Revision        int64  `json:"revision"`
	MaxDeviationBps *int   `json:"maxDeviationBps,omitempty"`
}

func normalizeIntent(intent *Intent) (int64, string, error) {
	stake, valid := units(intent.Amount)
	if !valid || !symbolValid(intent.Symbol) || (intent.Direction != "up" && intent.Direction != "down") ||
		(intent.MaxDeviationBps != nil && (*intent.MaxDeviationBps < 0 || *intent.MaxDeviationBps > 10000)) {
		return 0, "", invalid("invalid_event_order")
	}
	intent.Amount = amount(stake)
	if intent.QuoteID != "" {
		quoteID, err := strconv.ParseInt(intent.QuoteID, 10, 64)
		if err != nil || quoteID < 1 {
			return 0, "", invalid("invalid_event_order")
		}
		intent.QuoteID = strconv.FormatInt(quoteID, 10)
	}
	raw, err := json.Marshal(intent)
	return stake, string(raw), err
}

func (s *Service) admitOrder(ctx context.Context, tx *sql.Tx, user, stake, revision, requestID int64, intent Intent) (Market, error) {
	var market Market
	if s.cash {
		if err := requireCustody(ctx, tx, stake, 0); err != nil {
			return market, err
		}
	}
	if intent.Revision != revision {
		return market, conflict("event_rules_changed")
	}
	risk, err := walletRisk(ctx, tx, user)
	if err != nil {
		return market, err
	}
	if risk.paused {
		return market, conflict("event_risk_paused")
	}
	current, err := policy(ctx, tx)
	if err != nil {
		return market, err
	}
	for _, candidate := range current.Markets {
		if candidate.Symbol == intent.Symbol && candidate.Seconds == intent.Seconds {
			market = candidate
			break
		}
	}
	if !current.Enabled || !current.symbolEnabled(intent.Symbol) || !market.Enabled {
		return market, conflict("event_orders_paused")
	}
	minimum, _ := units(market.MinAmount)
	maximum, _ := units(market.MaxAmount)
	if risk.maxStake > 0 {
		if stake > risk.maxStake {
			return market, conflict("event_risk_amount_limit")
		}
		minimum = min(minimum, risk.maxStake)
	}
	if stake < minimum || stake > maximum {
		return market, invalid("event_order_amount_out_of_range")
	}
	var totalOpen, symbolOpen, durationOpen int
	err = tx.QueryRowContext(ctx, `SELECT count(*),count(*) FILTER (WHERE symbol=$2),
		count(*) FILTER (WHERE symbol=$2 AND duration=$3) FROM (
			SELECT symbol,extract(epoch from expires_at-accepted_at)::int AS duration
			FROM event_orders WHERE user_id=$1 AND outcome IS NULL
			UNION ALL
			SELECT intent->>'symbol',(intent->>'seconds')::int FROM event_order_requests
			WHERE user_id=$1 AND order_id IS NULL AND error_code IS NULL AND ($4::bigint=0 OR id<$4) AND deadline_at>statement_timestamp()
		) active`, user, market.Symbol, market.Seconds, requestID).Scan(&totalOpen, &symbolOpen, &durationOpen)
	if err != nil {
		return market, err
	}
	if risk.maxOpen > 0 && totalOpen >= risk.maxOpen {
		return market, conflict("event_risk_order_limit")
	}
	if current.MaxOpen > 0 && totalOpen >= current.MaxOpen {
		return market, conflict("event_order_limit")
	}
	if limit := current.MaxOpenBySymbol[market.Symbol]; limit > 0 && symbolOpen >= limit {
		return market, conflict("event_symbol_order_limit")
	}
	if market.MaxOpen > 0 && durationOpen >= market.MaxOpen {
		return market, conflict("event_duration_order_limit")
	}
	return market, nil
}

func fillOrder(ctx context.Context, tx *sql.Tx, user, stake, revision, sample int64, accepted time.Time,
	key, payload string, intent Intent, market Market) (int64, error) {
	expiry := accepted.Add(time.Duration(market.Seconds) * time.Second)
	rate := market.rateFor(intent.Direction)
	maxProfit := profit(stake, rate)
	if err := requireExposure(ctx, tx, intent, expiry, maxProfit); err != nil {
		return 0, err
	}
	var order int64
	err := tx.QueryRowContext(ctx, `INSERT INTO event_orders(user_id,revision,symbol,direction,stake,profit,profit_bps,
		entry_sample,accepted_at,expires_at,next_attempt_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10::timestamptz+interval '1 second') RETURNING id`,
		user, revision, intent.Symbol, intent.Direction, stake, maxProfit, rate, sample, accepted, expiry).Scan(&order)
	if err != nil {
		return 0, err
	}
	journal, err := requestJournal(ctx, tx, user, key, "order", payload, order)
	if err != nil {
		return 0, err
	}
	if err := post(ctx, tx, journal, userAccount(user, "event"), userAccount(user, "frozen"), stake, "event_insufficient_balance"); err != nil {
		return 0, err
	}
	if err := post(ctx, tx, journal, "reserve", "reserved", maxProfit, "event_insufficient_reserve"); err != nil {
		return 0, err
	}
	return order, reservePartnerOrder(ctx, tx, journal, order, user, maxProfit, accepted, expiry)
}

type Order struct {
	ID              string     `json:"id"`
	Address         string     `json:"address,omitempty"`
	Revision        int64      `json:"revision"`
	Symbol          string     `json:"symbol"`
	Direction       string     `json:"direction"`
	Stake           string     `json:"stake"`
	Profit          string     `json:"profit"`
	ProfitBps       int        `json:"profitBps"`
	EntryPrice      string     `json:"entryPrice"`
	EntryObservedAt time.Time  `json:"entryObservedAt"`
	AcceptedAt      time.Time  `json:"acceptedAt"`
	ExpiresAt       time.Time  `json:"expiresAt"`
	ClosePrice      *string    `json:"closePrice,omitempty"`
	CloseObservedAt *time.Time `json:"closeObservedAt,omitempty"`
	NextObservedAt  *time.Time `json:"nextObservedAt,omitempty"`
	Outcome         string     `json:"outcome"`
	SettledAt       *time.Time `json:"settledAt,omitempty"`
	Reason          *string    `json:"reason,omitempty"`
	Payout          *string    `json:"payout,omitempty"`
}

type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

const pageSize = 50

func (s *Service) Orders(ctx context.Context, user, before int64, lookup, status string) (Page[Order], error) {
	return s.FilteredOrders(ctx, user, before, OrderFilter{Lookup: lookup, Status: status})
}

func (s *Service) FilteredOrders(ctx context.Context, user, before int64, filter OrderFilter) (Page[Order], error) {
	page := Page[Order]{Items: make([]Order, 0)}
	rows, err := s.db.QueryContext(ctx, `SELECT o.id::text, u.address, o.revision, o.symbol, o.direction,
		o.stake, o.profit, o.profit_bps, entry.price::text, entry.observed_at, o.accepted_at, o.expires_at,
		closing.price::text, closing.observed_at, following.observed_at, coalesce(o.outcome,'open'),
		o.settled_at, o.reason, o.payout
		FROM event_orders o JOIN wallet_users u ON u.id=o.user_id
		JOIN event_prices entry ON entry.id=o.entry_sample
		LEFT JOIN event_prices closing ON closing.id=o.close_sample
		LEFT JOIN event_prices following ON following.id=o.next_sample
		WHERE `+orderConditions+` AND ($5::bigint=0 OR o.user_id=$5) AND ($6::bigint=0 OR o.id<$6)
		ORDER BY o.id DESC LIMIT $7`, append(filter.args(), user, before, pageSize+1)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var row Order
		var stake, gain int64
		var payout sql.NullInt64
		if err := rows.Scan(&row.ID, &row.Address, &row.Revision, &row.Symbol, &row.Direction,
			&stake, &gain, &row.ProfitBps, &row.EntryPrice, &row.EntryObservedAt, &row.AcceptedAt, &row.ExpiresAt,
			&row.ClosePrice, &row.CloseObservedAt, &row.NextObservedAt, &row.Outcome,
			&row.SettledAt, &row.Reason, &payout); err != nil {
			return page, err
		}
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].ID
			break
		}
		row.Stake, row.Profit = amount(stake), amount(gain)
		if payout.Valid {
			text := amount(payout.Int64)
			row.Payout = &text
		}
		if user != 0 {
			row.Address = ""
		}
		page.Items = append(page.Items, row)
	}
	return page, rows.Err()
}

type Posting struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Amount string `json:"amount"`
}

type LedgerEntry struct {
	ID        string    `json:"id"`
	Kind      string    `json:"kind"`
	OrderID   string    `json:"orderId,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	Postings  []Posting `json:"postings"`
}

func (s *Service) Ledger(ctx context.Context, user, before int64) (Page[LedgerEntry], error) {
	page := Page[LedgerEntry]{Items: make([]LedgerEntry, 0)}
	rows, err := s.db.QueryContext(ctx, `WITH journals AS (SELECT id, kind, order_id, created_at
		FROM event_journals WHERE user_id=$1 AND ($2::bigint=0 OR id<$2) ORDER BY id DESC LIMIT $3)
		SELECT j.id::text, j.kind, coalesce(j.order_id::text,''), j.created_at, p.debit, p.credit, p.amount
		FROM journals j JOIN event_postings p ON p.journal_id=j.id
		WHERE NOT (p.debit IN ('partner_budget','partner_locked') AND p.credit IN ('partner_budget','partner_locked'))
		ORDER BY j.id DESC, p.id`,
		user, before, pageSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var row LedgerEntry
		var debit, credit string
		var value int64
		if err := rows.Scan(&row.ID, &row.Kind, &row.OrderID, &row.CreatedAt, &debit, &credit, &value); err != nil {
			return page, err
		}
		size := len(page.Items)
		if size == 0 || page.Items[size-1].ID != row.ID {
			if size == pageSize {
				page.NextCursor = page.Items[pageSize-1].ID
				break
			}
			page.Items = append(page.Items, row)
		}
		entry := &page.Items[len(page.Items)-1]
		prefix := userAccount(user, "")
		entry.Postings = append(entry.Postings, Posting{
			From: ledgerBucket(prefix, debit), To: ledgerBucket(prefix, credit), Amount: amount(value),
		})
	}
	return page, rows.Err()
}

func ledgerBucket(prefix, key string) string {
	if len(key) > len(prefix) && key[:len(prefix)] == prefix {
		return key[len(prefix):]
	}
	return key
}

func outcome(direction string, comparison int) string {
	switch {
	case comparison == 0:
		return "tie"
	case (direction == "up") == (comparison > 0):
		return "win"
	default:
		return "loss"
	}
}

func (s *Service) settleOne(ctx context.Context) (bool, error) {
	var found bool
	err := s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var id, user, stake, maxProfit, entry int64
		var symbol, direction string
		var expiry, now time.Time
		err := tx.QueryRowContext(ctx, `SELECT id,user_id,stake,profit,entry_sample,symbol,direction,expires_at,clock_timestamp()
			FROM event_orders WHERE outcome IS NULL AND next_attempt_at<=statement_timestamp()
			AND expires_at+interval '1 second'<=statement_timestamp()
			ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE`).Scan(&id, &user, &stake, &maxProfit, &entry, &symbol, &direction, &expiry, &now)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		var closeID, nextID int64
		var comparison int
		err = tx.QueryRowContext(ctx, `WITH at_expiry AS (
			SELECT id,feed_id,price FROM event_prices WHERE symbol=$1 AND observed_at BETWEEN $3::timestamptz-interval '5 seconds' AND $3
			ORDER BY observed_at DESC,id DESC LIMIT 1
		), after_expiry AS (
			SELECT id,feed_id FROM event_prices WHERE symbol=$1 AND observed_at>$3 AND observed_at<=$3+interval '5 seconds'
			ORDER BY observed_at,id LIMIT 1
		) SELECT a.id,b.id,sign(a.price-entry.price)::integer
		FROM at_expiry a JOIN after_expiry b ON a.feed_id=b.feed_id JOIN event_prices entry ON entry.id=$2`,
			symbol, entry, expiry).Scan(&closeID, &nextID, &comparison)
		verdict := "void"
		var reason any
		switch {
		case err == nil:
			verdict = outcome(direction, comparison)
		case !errors.Is(err, sql.ErrNoRows):
			return err
		case now.Before(expiry.Add(evidenceWait)):
			_, err = tx.ExecContext(ctx, "UPDATE event_orders SET next_attempt_at=least($2::timestamptz,$3::timestamptz) WHERE id=$1",
				id, now.Add(2*time.Second), expiry.Add(evidenceWait))
			return err
		default:
			reason = "missing_expiry_evidence"
		}
		var journal int64
		if err := tx.QueryRowContext(ctx, "INSERT INTO event_journals(user_id,kind,order_id) VALUES ($1,'settlement',$2) RETURNING id",
			user, id).Scan(&journal); err != nil {
			return err
		}
		payout := stake
		stakeTarget, reserveTarget := userAccount(user, "event"), "reserve"
		switch verdict {
		case "win":
			reserveTarget = stakeTarget
			payout += maxProfit
		case "loss":
			stakeTarget, payout = "reserve", 0
		}
		if err := post(ctx, tx, journal, userAccount(user, "frozen"), stakeTarget, stake, ""); err != nil {
			return err
		}
		if err := post(ctx, tx, journal, "reserved", reserveTarget, maxProfit, ""); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE event_orders SET outcome=$2,payout=$3,close_sample=nullif($4::bigint,0),
			next_sample=nullif($5::bigint,0),reason=$6,settled_at=clock_timestamp() WHERE id=$1`,
			id, verdict, payout, closeID, nextID, reason)
		if err != nil {
			return err
		}
		if err := settlePartnerOrder(ctx, tx, id, journal, verdict == "win"); err != nil || verdict != "win" {
			return err
		}
		return applyRisk(ctx, tx, user)
	})
	return found, err
}
