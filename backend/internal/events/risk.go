package events

import (
	"context"
	"database/sql"
	"time"
)

type RiskLimits struct {
	Enabled     bool   `json:"enabled"`
	WinLimit    int    `json:"winLimit"`
	ProfitLimit string `json:"profitLimit"`
}

type RiskPolicy struct {
	RiskLimits
	Revision  int64     `json:"revision"`
	StartedAt time.Time `json:"startedAt"`
}

func riskPolicy(ctx context.Context, db queryer) (RiskPolicy, error) {
	var policy RiskPolicy
	var limit int64
	err := db.QueryRowContext(ctx, `SELECT revision,enabled,win_limit,profit_limit,started_at FROM event_risk_policy WHERE id=1`).
		Scan(&policy.Revision, &policy.Enabled, &policy.WinLimit, &limit, &policy.StartedAt)
	policy.ProfitLimit = amount(limit)
	return policy, err
}

func (s *Service) RiskPolicy(ctx context.Context) (RiskPolicy, error) {
	return riskPolicy(ctx, s.db)
}

func (s *Service) SaveRiskPolicy(ctx context.Context, base int64, limits RiskLimits, audit Audit) (RiskPolicy, error) {
	var result RiskPolicy
	var profitLimit int64
	if limits.ProfitLimit != "" {
		var positive bool
		profitLimit, positive = units(limits.ProfitLimit)
		if !positive && (profitLimit != 0 || !amountPattern.MatchString(limits.ProfitLimit)) {
			return result, invalid("invalid_event_risk_policy")
		}
	}
	if base < 1 || limits.WinLimit < 0 || limits.WinLimit > 2147483647 || (limits.Enabled && limits.WinLimit == 0 && profitLimit == 0) {
		return result, invalid("invalid_event_risk_policy")
	}
	err := s.update(ctx, func(tx *sql.Tx, _ int64) error {
		result = RiskPolicy{RiskLimits: limits}
		result.ProfitLimit = amount(profitLimit)
		err := tx.QueryRowContext(ctx, `UPDATE event_risk_policy SET revision=revision+1, win_limit=$2, profit_limit=$3,
			started_at=CASE WHEN $4 AND NOT enabled THEN clock_timestamp() ELSE started_at END, enabled=$4
			WHERE id=1 AND revision=$1 RETURNING revision,started_at`, base, limits.WinLimit, profitLimit, limits.Enabled).
			Scan(&result.Revision, &result.StartedAt)
		if err == sql.ErrNoRows {
			return conflict("event_risk_policy_changed")
		}
		if err != nil {
			return err
		}
		if err := applyRisk(ctx, tx, 0); err != nil {
			return err
		}
		return audit(ctx, tx, result.Revision)
	})
	return result, err
}

// Run under the same transaction lock as settlement, admission and release.
// With user=0, re-evaluate all eligible wallets after a policy change.
func applyRisk(ctx context.Context, tx *sql.Tx, user int64) error {
	_, err := tx.ExecContext(ctx, `WITH current AS (
		SELECT started_at,win_limit,profit_limit FROM event_risk_policy WHERE id=1 AND enabled
	), candidates AS (
		SELECT o.user_id,o.outcome,o.payout-o.stake AS profit,
			count(*) FILTER (WHERE o.outcome='loss') OVER (PARTITION BY o.user_id ORDER BY o.settled_at DESC,o.id DESC) AS later_losses
		FROM current c CROSS JOIN event_orders o
		WHERE ($1::bigint=0 OR o.user_id=$1) AND o.settled_at >= c.started_at
		AND o.settled_at > coalesce((SELECT max(f.released_at) FROM event_risk_flags f WHERE f.user_id=o.user_id),'-infinity')
		AND NOT EXISTS(SELECT 1 FROM event_risk_flags f WHERE f.user_id=o.user_id AND f.released_at IS NULL)
	), totals AS (
		SELECT user_id,count(*) FILTER (WHERE outcome='win' AND later_losses=0) AS streak,sum(profit) AS net
		FROM candidates GROUP BY user_id
	)
	INSERT INTO event_risk_flags(user_id,win_streak,net_profit,win_limit,profit_limit)
	SELECT t.user_id,t.streak,t.net,c.win_limit,c.profit_limit FROM totals t CROSS JOIN current c
	WHERE (c.win_limit>0 AND t.streak>=c.win_limit) OR (c.profit_limit>0 AND t.net>=c.profit_limit)
	ON CONFLICT (user_id) WHERE released_at IS NULL DO NOTHING`, user)
	return err
}

const activeRiskSQL = `EXISTS(SELECT 1 FROM event_risk_flags WHERE user_id=$1 AND released_at IS NULL)`

type RiskFlag struct {
	ID           string     `json:"id"`
	Address      string     `json:"address"`
	WinStreak    int64      `json:"winStreak"`
	NetProfit    string     `json:"netProfit"`
	WinTriggered bool       `json:"winTriggered"`
	NetTriggered bool       `json:"netTriggered"`
	FlaggedAt    time.Time  `json:"flaggedAt"`
	ReleasedAt   *time.Time `json:"releasedAt,omitempty"`
}

func (s *Service) RiskFlags(ctx context.Context, before int64, lookup, status string) (Page[RiskFlag], error) {
	page := Page[RiskFlag]{Items: make([]RiskFlag, 0)}
	rows, err := s.db.QueryContext(ctx, `SELECT f.id::text,u.address,f.win_streak,
		trim_scale(f.net_profit/1000000::numeric)::text,
		f.win_limit>0 AND f.win_streak>=f.win_limit,f.profit_limit>0 AND f.net_profit>=f.profit_limit,
		f.flagged_at,f.released_at
		FROM event_risk_flags f JOIN wallet_users u ON u.id=f.user_id
		WHERE ($1::bigint=0 OR f.id<$1) AND ($2='' OR u.address=$2)
		AND ($3='' OR ($3='active' AND f.released_at IS NULL) OR ($3='released' AND f.released_at IS NOT NULL))
		ORDER BY f.id DESC LIMIT $4`, before, lookup, status, pageSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].ID
			break
		}
		var row RiskFlag
		if err := rows.Scan(&row.ID, &row.Address, &row.WinStreak, &row.NetProfit, &row.WinTriggered,
			&row.NetTriggered, &row.FlaggedAt, &row.ReleasedAt); err != nil {
			return page, err
		}
		page.Items = append(page.Items, row)
	}
	return page, rows.Err()
}

func (s *Service) ReleaseRisk(ctx context.Context, id int64, audit Audit) error {
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var flag int64
		err := tx.QueryRowContext(ctx, `UPDATE event_risk_flags SET released_at=clock_timestamp()
			WHERE id=$1 AND released_at IS NULL RETURNING id`, id).Scan(&flag)
		if err == sql.ErrNoRows {
			return conflict("event_risk_already_released")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, flag)
	})
}
