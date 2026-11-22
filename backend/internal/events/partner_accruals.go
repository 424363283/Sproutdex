package events

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"time"
)

func reservePartnerOrder(ctx context.Context, tx *sql.Tx, journal, order, customer, gain int64, accepted, expiry time.Time) error {
	if !expiry.Before(accepted.Add(time.Hour)) || gain == 0 {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE chain AS (
		SELECT p.user_id,p.parent_id,p.status,1 AS level
		FROM event_partner_referrals r JOIN event_partners p ON p.user_id=r.partner_id
		JOIN event_partner_policy rule ON rule.id=1 AND rule.enabled
		WHERE r.customer_id=$1 AND r.bound_at<=$2 AND r.expires_at>$2 AND p.status='active'
			AND NOT EXISTS(SELECT 1 FROM event_partners WHERE user_id=$1)
		UNION ALL
		SELECT p.user_id,p.parent_id,p.status,c.level+1 FROM chain c
		JOIN event_partners p ON p.user_id=c.parent_id AND p.status='active'
		WHERE c.level<3
	) SELECT user_id,level FROM chain ORDER BY level`, customer, accepted)
	if err != nil {
		return err
	}
	defer rows.Close()
	type share struct {
		partner, value int64
		level          int
	}
	var shares []share
	var total int64
	for rows.Next() {
		var item share
		if err := rows.Scan(&item.partner, &item.level); err != nil {
			return err
		}
		item.value = profit(gain, partnerRates[item.level-1])
		if item.value > 0 {
			shares = append(shares, item)
			total += item.value
		}
	}
	if err := rows.Err(); err != nil || total == 0 {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	var remaining int64
	err = tx.QueryRowContext(ctx, `SELECT least(
		(SELECT balance FROM event_accounts WHERE account='partner_budget'),
		p.daily_limit-coalesce(sum(a.amount),0),
		p.customer_limit-coalesce(sum(a.amount) FILTER (WHERE a.customer_id=$1),0))
		FROM event_partner_policy p LEFT JOIN event_partner_accruals a
		ON a.budget_day=($2::timestamptz AT TIME ZONE 'Asia/Shanghai')::date AND a.state<>'released'
		WHERE p.id=1 GROUP BY p.daily_limit,p.customer_limit`, customer, expiry).Scan(&remaining)
	if err != nil || remaining <= 0 {
		return err
	}
	var reserved int64
	for _, item := range shares {
		if remaining < total {
			// The customer limit is at most five USDC, so this product fits in int64.
			item.value = item.value * remaining / total
		}
		if item.value == 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO event_partner_accruals(order_id,customer_id,partner_id,level,amount,budget_day)
			VALUES ($1,$2,$3,$4,$5,($6::timestamptz AT TIME ZONE 'Asia/Shanghai')::date)`,
			order, customer, item.partner, item.level, item.value, expiry); err != nil {
			return err
		}
		reserved += item.value
	}
	return post(ctx, tx, journal, "partner_budget", "partner_locked", reserved, "partner_budget_unfunded")
}

func settlePartnerOrder(ctx context.Context, tx *sql.Tx, order, journal int64, won bool) error {
	if won {
		_, err := tx.ExecContext(ctx, `UPDATE event_partner_accruals SET state='earned',
			earned_at=(SELECT settled_at FROM event_orders WHERE id=$1) WHERE order_id=$1 AND state='reserved'`, order)
		return err
	}
	var released int64
	err := tx.QueryRowContext(ctx, `WITH cancelled AS (
		UPDATE event_partner_accruals SET state='released' WHERE order_id=$1 AND state='reserved' RETURNING amount
	) SELECT coalesce(sum(amount),0) FROM cancelled`, order).Scan(&released)
	if err != nil {
		return err
	}
	return post(ctx, tx, journal, "partner_locked", "partner_budget", released, "")
}

func (s *Service) creditPartnerDue(ctx context.Context, asOf time.Time) (bool, error) {
	var found bool
	err := s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var order, partner, value int64
		var level int
		err := tx.QueryRowContext(ctx, `SELECT order_id,partner_id,amount,level FROM event_partner_accruals
			WHERE state='earned' AND earned_at<(date_trunc('day',$1::timestamptz AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')
			ORDER BY earned_at,order_id,level LIMIT 1`, asOf).Scan(&order, &partner, &value, &level)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if s.cash {
			var healthy bool
			if err := tx.QueryRowContext(ctx, "SELECT "+custodyReadySQL+" FROM event_custody c WHERE id=1").Scan(&healthy); err != nil || !healthy {
				return err
			}
		}
		found = true
		var journal int64
		if err := tx.QueryRowContext(ctx, `INSERT INTO event_journals(user_id,kind,order_id)
			VALUES ($1,'partner_credit',$2) RETURNING id`, partner, order).Scan(&journal); err != nil {
			return err
		}
		account := userAccount(partner, "funding")
		if _, err := tx.ExecContext(ctx, "INSERT INTO event_accounts(account) VALUES ($1) ON CONFLICT DO NOTHING", account); err != nil {
			return err
		}
		if err := post(ctx, tx, journal, "partner_locked", account, value, ""); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE event_partner_accruals SET state='credited',journal_id=$3
			WHERE order_id=$1 AND level=$2 AND state='earned'`, order, level, journal)
		return err
	})
	return found, err
}

func (s *Service) runPartnerCredits(ctx context.Context, log *slog.Logger) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case asOf := <-timer.C:
			delay := 10 * time.Second
			for range 32 {
				job, cancel := context.WithTimeout(ctx, 5*time.Second)
				found, err := s.creditPartnerDue(job, asOf)
				cancel()
				if err != nil && ctx.Err() == nil {
					log.Error("partner commission credit", "error", err)
				}
				if err != nil || !found {
					delay = 10 * time.Second
					break
				}
				delay = 250 * time.Millisecond
			}
			timer.Reset(delay)
		}
	}
}
