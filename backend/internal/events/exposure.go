package events

import (
	"context"
	"database/sql"
	"time"
)

type ExposureLimit struct {
	ID            int64  `json:"id,omitempty"`
	Symbol        string `json:"symbol"`
	Seconds       int    `json:"seconds"`
	Direction     string `json:"direction"`
	BucketSeconds int    `json:"bucketSeconds"`
	MaxProfit     string `json:"maxProfit"`
}

func (s *Service) ExposureLimits(ctx context.Context) ([]ExposureLimit, error) {
	limits := make([]ExposureLimit, 0)
	rows, err := s.db.QueryContext(ctx, `SELECT id,symbol,duration_seconds,direction,bucket_seconds,max_profit
		FROM event_risk_exposure ORDER BY symbol,duration_seconds,direction,bucket_seconds`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var rule ExposureLimit
		var limit int64
		if err := rows.Scan(&rule.ID, &rule.Symbol, &rule.Seconds, &rule.Direction, &rule.BucketSeconds, &limit); err != nil {
			return nil, err
		}
		rule.MaxProfit = amount(limit)
		limits = append(limits, rule)
	}
	return limits, rows.Err()
}

func (s *Service) SaveExposureLimit(ctx context.Context, input ExposureLimit, audit Audit) error {
	limit, valid := units(input.MaxProfit)
	if input.ID != 0 || !valid || !symbolValid(input.Symbol) || !riskScopeValid(input.Symbol, input.Seconds) ||
		input.BucketSeconds < 0 || input.BucketSeconds > 86400 ||
		(input.Direction != "" && input.Direction != "up" && input.Direction != "down") {
		return invalid("invalid_event_exposure_limit")
	}
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var id int64
		err := tx.QueryRowContext(ctx, `INSERT INTO event_risk_exposure(symbol,duration_seconds,direction,bucket_seconds,max_profit)
			VALUES($1,$2,$3,$4,$5) ON CONFLICT (symbol,duration_seconds,direction,bucket_seconds)
			DO UPDATE SET max_profit=excluded.max_profit RETURNING id`,
			input.Symbol, input.Seconds, input.Direction, input.BucketSeconds, limit).Scan(&id)
		if err != nil {
			return err
		}
		return audit(ctx, tx, id)
	})
}

func (s *Service) RemoveExposureLimit(ctx context.Context, id int64, audit Audit) error {
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		err := tx.QueryRowContext(ctx, "DELETE FROM event_risk_exposure WHERE id=$1 RETURNING id", id).Scan(&id)
		if err == sql.ErrNoRows {
			return conflict("event_exposure_limit_missing")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, id)
	})
}

type exposureBreach struct{ ruleID int64 }

func (e *exposureBreach) Error() string { return "event_market_exposure_limit" }
func (e *exposureBreach) Unwrap() error { return conflict(e.Error()) }

func requireExposure(ctx context.Context, tx *sql.Tx, intent Intent, expiry time.Time, gain int64) error {
	var ruleID int64
	err := tx.QueryRowContext(ctx, `SELECT r.id FROM event_risk_exposure r WHERE r.symbol=$1 AND (r.duration_seconds=0 OR r.duration_seconds=$2)
		AND (r.direction='' OR r.direction=$3) AND r.max_profit < $5+coalesce((
			SELECT sum(o.profit) FROM event_orders o WHERE o.outcome IS NULL AND o.symbol=r.symbol
			AND (r.direction='' OR o.direction=r.direction)
			AND (r.duration_seconds=0 OR o.expires_at=o.accepted_at+r.duration_seconds*interval '1 second')
			AND (r.bucket_seconds=0 OR
				floor(extract(epoch from o.expires_at)/nullif(r.bucket_seconds,0))=
				floor(extract(epoch from $4::timestamptz)/nullif(r.bucket_seconds,0)))
		),0) ORDER BY r.id LIMIT 1`, intent.Symbol, intent.Seconds, intent.Direction, expiry, gain).Scan(&ruleID)
	if err == sql.ErrNoRows {
		return nil
	}
	if err == nil {
		return &exposureBreach{ruleID: ruleID}
	}
	return err
}

type ExposureHit struct {
	ID        string    `json:"id"`
	RuleID    int64     `json:"ruleId"`
	Address   string    `json:"address"`
	Symbol    string    `json:"symbol"`
	Seconds   int       `json:"seconds"`
	Direction string    `json:"direction"`
	Amount    string    `json:"amount"`
	DecidedAt time.Time `json:"decidedAt"`
}

func (s *Service) ExposureHits(ctx context.Context, before int64, lookup string) (Page[ExposureHit], error) {
	page := Page[ExposureHit]{Items: make([]ExposureHit, 0)}
	rows, err := s.db.QueryContext(ctx, `SELECT r.id::text,r.exposure_rule_id,u.address,r.intent->>'symbol',
		(r.intent->>'seconds')::int,r.intent->>'direction',r.stake,r.decided_at
		FROM event_order_requests r JOIN wallet_users u ON u.id=r.user_id
		WHERE r.exposure_rule_id IS NOT NULL AND ($1::bigint=0 OR r.id<$1) AND ($2='' OR u.address=$2)
		ORDER BY r.id DESC LIMIT $3`, before, lookup, pageSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		var hit ExposureHit
		var stake int64
		if err := rows.Scan(&hit.ID, &hit.RuleID, &hit.Address, &hit.Symbol, &hit.Seconds, &hit.Direction, &stake, &hit.DecidedAt); err != nil {
			return page, err
		}
		hit.Amount = amount(stake)
		page.Items = append(page.Items, hit)
	}
	return page, rows.Err()
}
