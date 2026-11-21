package events

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"
)

type RiskLimits struct {
	Enabled            bool   `json:"enabled"`
	WinLimit           int    `json:"winLimit"`
	ProfitLimit        string `json:"profitLimit"`
	OrderLimit         int    `json:"orderLimit"`
	StakeLimit         string `json:"stakeLimit"`
	WindowSeconds      int    `json:"windowSeconds"`
	RestrictedAmount   string `json:"restrictedAmount"`
	RestrictedOpen     int    `json:"restrictedOpen"`
	RestrictionSeconds int    `json:"restrictionSeconds"`
	RepeatAction       string `json:"repeatAction"`
	Symbol             string `json:"symbol"`
	Seconds            int    `json:"seconds"`
}

type RiskPolicy struct {
	RiskLimits
	Revision  int64     `json:"revision"`
	StartedAt time.Time `json:"startedAt"`
}

func riskPolicy(ctx context.Context, db queryer) (RiskPolicy, error) {
	var p RiskPolicy
	var net, stake, restricted int64
	err := db.QueryRowContext(ctx, `SELECT revision,enabled,win_limit,profit_limit,started_at,order_limit,stake_limit,
		window_seconds,restricted_stake,restricted_open,restriction_seconds,repeat_action,symbol,duration_seconds
		FROM event_risk_policy WHERE id=1`).Scan(&p.Revision, &p.Enabled, &p.WinLimit, &net, &p.StartedAt,
		&p.OrderLimit, &stake, &p.WindowSeconds, &restricted, &p.RestrictedOpen, &p.RestrictionSeconds,
		&p.RepeatAction, &p.Symbol, &p.Seconds)
	p.ProfitLimit, p.StakeLimit, p.RestrictedAmount = amount(net), amount(stake), amount(restricted)
	return p, err
}

func (s *Service) RiskPolicy(ctx context.Context) (RiskPolicy, error) {
	return riskPolicy(ctx, s.db)
}

func optionalRiskAmount(raw string) (int64, bool) {
	if raw == "" {
		return 0, true
	}
	value, positive := units(raw)
	return value, positive || value == 0 && amountPattern.MatchString(raw)
}

func riskScopeValid(symbol string, seconds int) bool {
	return (symbol == "" || symbolValid(symbol)) && seconds >= 0 && seconds <= 86400
}

func (s *Service) SaveRiskPolicy(ctx context.Context, base int64, limits RiskLimits, audit Audit) (RiskPolicy, error) {
	var result RiskPolicy
	if limits.WindowSeconds == 0 {
		limits.WindowSeconds = 900
	}
	if limits.RestrictedAmount == "" {
		limits.RestrictedAmount = "2"
	}
	if limits.RestrictedOpen == 0 {
		limits.RestrictedOpen = 1
	}
	if limits.RestrictionSeconds == 0 {
		limits.RestrictionSeconds = 1800
	}
	if limits.RepeatAction == "" {
		limits.RepeatAction = "pause"
	}
	net, netOK := optionalRiskAmount(limits.ProfitLimit)
	stake, stakeOK := optionalRiskAmount(limits.StakeLimit)
	restricted, restrictedOK := units(limits.RestrictedAmount)
	if base < 1 || !netOK || !stakeOK || !restrictedOK || limits.WinLimit < 0 || limits.WinLimit > 2147483647 ||
		limits.OrderLimit < 0 || limits.OrderLimit > 2147483647 || limits.WindowSeconds < 1 || limits.WindowSeconds > 2592000 ||
		limits.RestrictedOpen < 1 || limits.RestrictedOpen > 1000 || limits.RestrictionSeconds < 1 || limits.RestrictionSeconds > 2592000 ||
		(limits.RepeatAction != "pause" && limits.RepeatAction != "limit") || !riskScopeValid(limits.Symbol, limits.Seconds) ||
		(limits.Enabled && limits.WinLimit == 0 && net == 0 && limits.OrderLimit == 0 && stake == 0) {
		return result, invalid("invalid_event_risk_policy")
	}
	err := s.update(ctx, func(tx *sql.Tx, _ int64) error {
		res, err := tx.ExecContext(ctx, `UPDATE event_risk_policy SET revision=revision+1,win_limit=$2,profit_limit=$3,
			started_at=CASE WHEN $4 AND NOT enabled THEN clock_timestamp() ELSE started_at END,enabled=$4,
			order_limit=$5,stake_limit=$6,window_seconds=$7,restricted_stake=$8,restricted_open=$9,restriction_seconds=$10,
			repeat_action=$11,symbol=$12,duration_seconds=$13 WHERE id=1 AND revision=$1`, base, limits.WinLimit,
			net, limits.Enabled, limits.OrderLimit, stake, limits.WindowSeconds, restricted, limits.RestrictedOpen,
			limits.RestrictionSeconds, limits.RepeatAction, limits.Symbol, limits.Seconds)
		if err != nil {
			return err
		}
		if count, err := res.RowsAffected(); err != nil {
			return err
		} else if count == 0 {
			return conflict("event_risk_policy_changed")
		}
		result, err = riskPolicy(ctx, tx)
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

type RequestRiskMetrics struct {
	OrderCount int64  `json:"orderCount"`
	OrderLimit int    `json:"orderLimit"`
	Stake      string `json:"stake"`
	StakeLimit string `json:"stakeLimit"`
}

type riskIncident struct {
	user, streak, winLimit, profitLimit int64
	net, kind, detail                   string
	requestMetrics                      *RequestRiskMetrics
}

const riskCutoff = `greatest(c.started_at, statement_timestamp()-c.window_seconds*interval '1 second',
	coalesce((SELECT max(greatest(f.flagged_at, f.released_at,
		CASE WHEN f.expires_at<=statement_timestamp() THEN f.expires_at END))
		FROM event_risk_flags f WHERE f.user_id=`

// Each escalation uses activity after the last automatic incident. Retrying a
// request or evaluating the same historical batch cannot advance the tier.
func applyRisk(ctx context.Context, tx *sql.Tx, user int64) error {
	rows, err := tx.QueryContext(ctx, `WITH current AS (
		SELECT * FROM event_risk_policy WHERE id=1 AND enabled AND (win_limit>0 OR profit_limit>0)
	), candidates AS (
		SELECT o.user_id,o.outcome,o.payout-o.stake AS profit,
			count(*) FILTER (WHERE o.outcome='loss') OVER (PARTITION BY o.user_id ORDER BY o.settled_at DESC,o.id DESC) AS losses
		FROM current c CROSS JOIN event_orders o
		WHERE ($1::bigint=0 OR o.user_id=$1) AND (c.symbol='' OR c.symbol=o.symbol)
			AND (c.duration_seconds=0 OR o.expires_at=o.accepted_at+c.duration_seconds*interval '1 second')
			AND o.settled_at>`+riskCutoff+`o.user_id AND f.source='auto'),'-infinity'))
	), totals AS (
		SELECT user_id,count(*) FILTER (WHERE outcome='win' AND losses=0) AS streak,sum(profit) AS net
		FROM candidates GROUP BY user_id
	) SELECT t.user_id,t.streak,t.net::text,c.win_limit,c.profit_limit FROM totals t CROSS JOIN current c
	WHERE (c.win_limit>0 AND t.streak>=c.win_limit) OR (c.profit_limit>0 AND t.net>=c.profit_limit)`, user)
	if err != nil {
		return err
	}
	defer rows.Close()
	var incidents []riskIncident
	for rows.Next() {
		item := riskIncident{kind: "settlement"}
		if err := rows.Scan(&item.user, &item.streak, &item.net, &item.winLimit, &item.profitLimit); err != nil {
			return err
		}
		incidents = append(incidents, item)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, item := range incidents {
		if err := advanceRisk(ctx, tx, item); err != nil {
			return err
		}
	}
	return nil
}

func applyRequestRisk(ctx context.Context, tx *sql.Tx, user int64, intent Intent) error {
	var metrics RequestRiskMetrics
	var orderHit, stakeHit bool
	err := tx.QueryRowContext(ctx, `SELECT count(r.id),c.order_limit,
		trim_scale(coalesce(sum(r.stake),0)/1000000::numeric)::text,trim_scale(c.stake_limit/1000000::numeric)::text,
		c.order_limit>0 AND count(r.id)>=c.order_limit,c.stake_limit>0 AND coalesce(sum(r.stake),0)>=c.stake_limit
		FROM event_risk_policy c LEFT JOIN event_order_requests r ON r.user_id=$1
			AND (c.symbol='' OR r.intent->>'symbol'=c.symbol)
			AND (c.duration_seconds=0 OR (r.intent->>'seconds')::int=c.duration_seconds)
			AND r.received_at>`+riskCutoff+`$1 AND f.source='auto'),'-infinity'))
		WHERE c.id=1 AND c.enabled AND (c.symbol='' OR c.symbol=$2) AND (c.duration_seconds=0 OR c.duration_seconds=$3)
			AND (c.order_limit>0 OR c.stake_limit>0)
		GROUP BY c.order_limit,c.stake_limit`, user, intent.Symbol, intent.Seconds).
		Scan(&metrics.OrderCount, &metrics.OrderLimit, &metrics.Stake, &metrics.StakeLimit, &orderHit, &stakeHit)
	if err == sql.ErrNoRows || err == nil && !orderHit && !stakeHit {
		return nil
	}
	if err != nil {
		return err
	}
	detail := "order_count"
	if stakeHit {
		detail = "order_stake"
		if orderHit {
			detail = "order_count_and_stake"
		}
	}
	return advanceRisk(ctx, tx, riskIncident{user: user, kind: "submission", detail: detail, net: "0", requestMetrics: &metrics})
}

func advanceRisk(ctx context.Context, tx *sql.Tx, incident riskIncident) error {
	var stage string
	err := tx.QueryRowContext(ctx, `SELECT stage FROM event_risk_flags WHERE user_id=$1 AND source='auto'
		AND released_at IS NULL AND (expires_at IS NULL OR expires_at>statement_timestamp())`, incident.user).Scan(&stage)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if stage == "paused" {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE event_risk_flags SET released_at=least(expires_at,clock_timestamp())
		WHERE user_id=$1 AND source='auto' AND released_at IS NULL`, incident.user); err != nil {
		return err
	}
	metrics, err := json.Marshal(incident.requestMetrics)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO event_risk_flags(user_id,win_streak,net_profit,win_limit,profit_limit,
		stage,max_stake,max_open,expires_at,trigger_kind,trigger_detail,policy_revision,request_metrics)
		SELECT $1,$2,$3::numeric,$4,$5,CASE WHEN $6='limited' AND repeat_action='pause' THEN 'paused' ELSE 'limited' END,
		restricted_stake,restricted_open,clock_timestamp()+restriction_seconds*interval '1 second',$7,$8,revision,$9::jsonb
		FROM event_risk_policy WHERE id=1`, incident.user, incident.streak, incident.net, incident.winLimit, incident.profitLimit,
		stage, incident.kind, incident.detail, string(metrics))
	return err
}

type effectiveRisk struct {
	paused   bool
	maxStake int64
	maxOpen  int
	expires  sql.NullTime
}

func walletRisk(ctx context.Context, db queryer, user int64) (effectiveRisk, error) {
	var result effectiveRisk
	err := db.QueryRowContext(ctx, `SELECT coalesce(bool_or(stage='paused'),false),
		coalesce(min(nullif(max_stake,0)),0),coalesce(min(nullif(max_open,0)),0),min(expires_at)
		FROM event_risk_flags WHERE user_id=$1 AND released_at IS NULL
		AND (expires_at IS NULL OR expires_at>statement_timestamp())`, user).
		Scan(&result.paused, &result.maxStake, &result.maxOpen, &result.expires)
	return result, err
}

type WalletRestriction struct {
	Address    string `json:"address"`
	Action     string `json:"action"`
	MaxAmount  string `json:"maxAmount"`
	MaxOpen    int    `json:"maxOpen"`
	ForSeconds int    `json:"forSeconds"`
	Reason     string `json:"reason"`
}

func (s *Service) RestrictWallet(ctx context.Context, input WalletRestriction, audit Audit) error {
	stake, valid := optionalRiskAmount(input.MaxAmount)
	if !valid || input.MaxOpen < 0 || input.MaxOpen > 1000 || input.ForSeconds < 0 || input.ForSeconds > 2592000 ||
		len(input.Reason) == 0 || len(input.Reason) > 240 ||
		(input.Action != "pause" && (input.Action != "limit" || stake == 0 && input.MaxOpen == 0)) {
		return invalid("invalid_event_wallet_restriction")
	}
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var user, id int64
		// Keep a restriction tied to the same simulation identity as future
		// wallet sessions, including when another network verifies it later.
		lookup := `INSERT INTO event_wallets(address,user_id)
			SELECT address,id FROM wallet_users WHERE address=$1 ORDER BY (mode='testnet') DESC,id LIMIT 1
			ON CONFLICT (address) DO UPDATE SET address=excluded.address RETURNING user_id`
		if s.cash {
			lookup = `SELECT id FROM wallet_users WHERE address=$1`
		}
		err := tx.QueryRowContext(ctx, lookup, input.Address).Scan(&user)
		if err == sql.ErrNoRows {
			return conflict("event_risk_wallet_unknown")
		}
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE event_risk_flags SET released_at=least(expires_at,clock_timestamp())
			WHERE user_id=$1 AND source='manual' AND released_at IS NULL`, user); err != nil {
			return err
		}
		stage := "limited"
		if input.Action == "pause" {
			stage, stake, input.MaxOpen = "paused", 0, 0
		}
		err = tx.QueryRowContext(ctx, `INSERT INTO event_risk_flags(user_id,win_streak,net_profit,win_limit,profit_limit,
			source,stage,max_stake,max_open,expires_at,trigger_kind,trigger_detail)
			VALUES($1,0,0,0,0,'manual',$2,$3,$4,clock_timestamp()+nullif($5,0)*interval '1 second','manual',$6)
			RETURNING id`, user, stage, stake, input.MaxOpen, input.ForSeconds, input.Reason).Scan(&id)
		if err != nil {
			return err
		}
		return audit(ctx, tx, id)
	})
}

type RiskFlag struct {
	ID             string              `json:"id"`
	Address        string              `json:"address"`
	WinStreak      int64               `json:"winStreak"`
	NetProfit      string              `json:"netProfit"`
	WinTriggered   bool                `json:"winTriggered"`
	NetTriggered   bool                `json:"netTriggered"`
	FlaggedAt      time.Time           `json:"flaggedAt"`
	ReleasedAt     *time.Time          `json:"releasedAt,omitempty"`
	ExpiresAt      *time.Time          `json:"expiresAt,omitempty"`
	Source         string              `json:"source"`
	Stage          string              `json:"stage"`
	MaxAmount      string              `json:"maxAmount"`
	MaxOpen        int                 `json:"maxOpen"`
	TriggerKind    string              `json:"triggerKind"`
	Detail         string              `json:"detail"`
	PolicyRevision int64               `json:"policyRevision,omitempty"`
	RequestMetrics *RequestRiskMetrics `json:"requestMetrics,omitempty"`
}

func (s *Service) RiskFlags(ctx context.Context, before int64, lookup, status string) (Page[RiskFlag], error) {
	page := Page[RiskFlag]{Items: make([]RiskFlag, 0)}
	rows, err := s.db.QueryContext(ctx, `SELECT f.id::text,u.address,f.win_streak,
		trim_scale(f.net_profit/1000000::numeric)::text,
		f.win_limit>0 AND f.win_streak>=f.win_limit,f.profit_limit>0 AND f.net_profit>=f.profit_limit,f.flagged_at,
		coalesce(f.released_at,CASE WHEN f.expires_at<=statement_timestamp() THEN f.expires_at END),
		f.expires_at,f.source,f.stage,f.max_stake,f.max_open,f.trigger_kind,f.trigger_detail,
		coalesce(f.policy_revision,0),coalesce(f.request_metrics,'null')
		FROM event_risk_flags f JOIN wallet_users u ON u.id=f.user_id
		WHERE ($1::bigint=0 OR f.id<$1) AND ($2='' OR u.address=$2)
		AND ($3='' OR ($3='active')=(f.released_at IS NULL AND (f.expires_at IS NULL OR f.expires_at>statement_timestamp())))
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
		var stake int64
		var metrics []byte
		if err := rows.Scan(&row.ID, &row.Address, &row.WinStreak, &row.NetProfit, &row.WinTriggered, &row.NetTriggered,
			&row.FlaggedAt, &row.ReleasedAt, &row.ExpiresAt, &row.Source, &row.Stage, &stake, &row.MaxOpen, &row.TriggerKind, &row.Detail, &row.PolicyRevision, &metrics); err != nil {
			return page, err
		}
		row.MaxAmount = amount(stake)
		if err := json.Unmarshal(metrics, &row.RequestMetrics); err != nil {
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
			WHERE id=$1 AND released_at IS NULL AND (expires_at IS NULL OR expires_at>statement_timestamp()) RETURNING id`, id).Scan(&flag)
		if err == sql.ErrNoRows {
			return conflict("event_risk_already_released")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, flag)
	})
}
