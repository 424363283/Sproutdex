package events

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (c *Cash) Run(ctx context.Context, log *slog.Logger) {
	go c.Engine.Run(ctx, log)
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			job, cancel := context.WithTimeout(ctx, 20*time.Second)
			err := c.reconcile(job)
			cancel()
			if err != nil && ctx.Err() == nil {
				log.Warn("event custody reconciliation", "error", err)
			}
			timer.Reset(7 * time.Second)
		}
	}
}

func (c *Cash) reconcile(ctx context.Context) error {
	started := time.Now().UnixMilli()
	var created time.Time
	var cursor int64
	if err := c.Engine.db.QueryRowContext(ctx, "SELECT created_at,cursor_ms FROM event_custody WHERE id=1").
		Scan(&created, &cursor); err != nil {
		return err
	}
	start := max(created.UnixMilli(), cursor-int64((5*time.Minute)/time.Millisecond))
	observation, err := c.core.Observe(ctx, start)
	if err == nil {
		err = c.applyObservation(ctx, created, observation)
	}
	if err != nil {
		// Use a fresh context when the upstream consumed the poll deadline.
		stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		pauseErr := c.Engine.update(stop, func(tx *sql.Tx, _ int64) error {
			_, err := tx.ExecContext(stop, `UPDATE event_custody
				SET healthy=false,checked_at=to_timestamp($1::bigint::double precision/1000)
				WHERE id=1 AND (checked_at IS NULL OR checked_at<to_timestamp($1::bigint::double precision/1000))`, started)
			return err
		})
		return errors.Join(err, pauseErr)
	}
	return nil
}

func (c *Cash) applyObservation(ctx context.Context, created time.Time, observation cashObservation) error {
	sort.Slice(observation.Movements, func(i, j int) bool {
		a, b := observation.Movements[i], observation.Movements[j]
		if a.Time == b.Time {
			return a.Hash < b.Hash
		}
		return a.Time < b.Time
	})
	return c.Engine.update(ctx, func(tx *sql.Tx, _ int64) error {
		var newer bool
		if err := tx.QueryRowContext(ctx, `SELECT checked_at IS NULL OR checked_at<to_timestamp($1::bigint::double precision/1000)
			FROM event_custody WHERE id=1`, observation.Through).Scan(&newer); err != nil {
			return err
		}
		if !newer {
			return nil
		}
		for _, movement := range observation.Movements {
			if movement.Time < created.UnixMilli() || movement.Time > observation.Through {
				continue
			}
			if err := c.recordMovement(ctx, tx, movement); err != nil {
				return err
			}
		}
		if err := c.matchPayouts(ctx, tx); err != nil {
			return err
		}
		// Spot totals and ledger history may become visible at different times.
		// Keep replaying from the last balanced checkpoint until they agree.
		_, err := tx.ExecContext(ctx, `WITH reconciliation AS (
			SELECT $1::boolean AND $2::bigint=-(SELECT balance FROM event_accounts WHERE account='chain_clearing')
				AND NOT EXISTS(SELECT 1 FROM event_cash_receipts WHERE effect='unmatched') AS balanced
		)
		UPDATE event_custody SET healthy=balanced, observed=$2,
			cursor_ms=CASE WHEN balanced THEN $3 ELSE cursor_ms END,
			checked_at=to_timestamp($3::bigint::double precision/1000)
		FROM reconciliation WHERE id=1`, observation.SnapshotMatches, observation.Balance, observation.Through)
		return err
	})
}

func (c *Cash) recordMovement(ctx context.Context, tx *sql.Tx, movement coreMovement) error {
	d := movement.Delta
	d.User, d.Destination = strings.ToLower(d.User), strings.ToLower(d.Destination)
	hash := strings.ToLower(movement.Hash)
	if d.Type != "send" || d.SourceDex != "spot" || d.DestinationDex != "spot" ||
		d.User == d.Destination || (d.User != c.config.Address && d.Destination != c.config.Address) ||
		(d.Token != "USDC" && d.Token != c.config.Token) || !zeroFee(d.Fee) || !zeroFee(d.NativeTokenFee) ||
		!validCashAddress(d.User) || !validCashAddress(d.Destination) || !hashFormat.MatchString(hash) {
		return nil
	}
	value, valid := coreUnits(d.Amount)
	if !valid || value == 0 {
		return nil
	}
	// The listening network, pinned native token and wallet are immutable
	// for this ledger. A single-action HyperCore transfer has one hash.
	var inserted string
	err := tx.QueryRowContext(ctx, `INSERT INTO event_cash_receipts(hash,observed_ms,nonce,sender,recipient,amount)
		VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING hash`,
		hash, movement.Time, d.Nonce, d.User, d.Destination, value).Scan(&inserted)
	if errors.Is(err, sql.ErrNoRows) {
		var same bool
		err = tx.QueryRowContext(ctx, `SELECT (observed_ms,nonce,sender,recipient,amount)=
			($2,$3,$4,$5,$6) FROM event_cash_receipts WHERE hash=$1`,
			hash, movement.Time, d.Nonce, d.User, d.Destination, value).Scan(&same)
		if err == nil && !same {
			return errors.New("conflicting HyperCore transfer evidence")
		}
		return err
	}
	if err != nil || d.Destination != c.config.Address {
		return err
	}
	if d.User == c.config.Treasury {
		return bookMovement(ctx, tx, 0, hash, value, "reserve", "cash_reserve", "chain_clearing", "reserve")
	}
	if d.User == c.config.PartnerTreasury {
		return bookMovement(ctx, tx, 0, hash, value, "partner", "partner_funding", "chain_clearing", "partner_budget")
	}
	// The UI's signing window does not change the ownership of a transfer
	// that the chain accepted for this exact wallet, amount and nonce.
	var user, id int64
	err = tx.QueryRowContext(ctx, `SELECT r.user_id,r.id FROM event_cash_requests r JOIN wallet_users u ON u.id=r.user_id
		WHERE u.address=$1 AND r.kind='deposit' AND r.state='pending' AND r.amount=$2 AND r.nonce=$4
		AND floor(extract(epoch FROM r.created_at)*1000)<=$3`,
		d.User, value, movement.Time, d.Nonce).Scan(&user, &id)
	if errors.Is(err, sql.ErrNoRows) {
		return bookMovement(ctx, tx, 0, hash, value, "unallocated", "cash_unallocated", "chain_clearing", "unallocated")
	}
	if err != nil {
		return err
	}
	if err := bookMovement(ctx, tx, user, hash, value, "deposit", "cash_deposit", "chain_clearing", userAccount(user, "funding")); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "UPDATE event_cash_requests SET state='confirmed',hash=$2 WHERE id=$1", id, hash)
	return err
}

func (c *Cash) matchPayouts(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT r.id,r.user_id,r.amount,e.hash FROM event_cash_receipts e
		JOIN event_cash_requests r ON r.nonce=e.nonce
		JOIN wallet_users u ON u.id=r.user_id AND u.address=e.recipient
		WHERE e.effect='unmatched' AND e.sender=$1 AND r.kind='withdrawal' AND r.state='approved'
		AND r.amount=e.amount AND e.observed_ms>=floor(extract(epoch FROM r.approved_at)*1000)
		ORDER BY e.observed_ms,e.hash`, c.config.Address)
	if err != nil {
		return err
	}
	type match struct {
		id, user, value int64
		hash            string
	}
	var matches []match
	var last = make(map[int64]bool)
	for rows.Next() {
		var item match
		if err := rows.Scan(&item.id, &item.user, &item.value, &item.hash); err != nil {
			rows.Close()
			return err
		}
		if last[item.id] {
			rows.Close()
			return errors.New("multiple HyperCore transfers match withdrawal " + strconv.FormatInt(item.id, 10))
		}
		last[item.id] = true
		matches = append(matches, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, item := range matches {
		if err := bookMovement(ctx, tx, item.user, item.hash, item.value, "withdrawal", "cash_payment",
			userAccount(item.user, "withdrawing"), "chain_clearing"); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE event_cash_requests SET state='confirmed',hash=$2 WHERE id=$1", item.id, item.hash); err != nil {
			return err
		}
	}
	return nil
}

func bookMovement(ctx context.Context, tx *sql.Tx, user int64, hash string, value int64, effect, kind, from, to string) error {
	journal, err := cashJournal(ctx, tx, user, kind)
	if err != nil {
		return err
	}
	if err := post(ctx, tx, journal, from, to, value, ""); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "UPDATE event_cash_receipts SET effect=$2,journal_id=$3 WHERE hash=$1", hash, effect, journal)
	return err
}
