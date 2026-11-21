package events

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"
)

const defaultDeviationBps = 10

type OrderRequest struct {
	RequestID string `json:"requestId,omitempty"`
	Status    string `json:"status"`
	OrderID   string `json:"orderId,omitempty"`
	JournalID string `json:"journalId,omitempty"`
	ErrorCode string `json:"errorCode,omitempty"`
}

const orderRequestFields = `r.id::text,
	CASE WHEN r.order_id IS NOT NULL THEN 'filled' WHEN r.error_code IS NOT NULL THEN 'rejected'
		WHEN r.deadline_at<=statement_timestamp() THEN 'rejected' ELSE 'pending' END,
	coalesce(r.order_id::text,''),coalesce(j.id::text,''),
	coalesce(r.error_code,CASE WHEN r.order_id IS NULL AND r.deadline_at<=statement_timestamp()
		THEN 'event_quote_timeout' END,'')`

func (s *Service) OrderRequest(ctx context.Context, user, id int64) (OrderRequest, error) {
	var result OrderRequest
	err := s.db.QueryRowContext(ctx, `SELECT `+orderRequestFields+` FROM event_order_requests r
		LEFT JOIN event_journals j ON j.user_id=r.user_id AND j.request_key=r.request_key
		WHERE r.user_id=$1 AND r.id=$2`, user, id).
		Scan(&result.RequestID, &result.Status, &result.OrderID, &result.JournalID, &result.ErrorCode)
	if err == sql.ErrNoRows {
		return result, &Problem{404, "event_order_request_not_found"}
	}
	return result, err
}

func (s *Service) SubmitOrder(ctx context.Context, user int64, key string, intent Intent) (OrderRequest, error) {
	var result OrderRequest
	if !requestPattern.MatchString(key) {
		return result, invalid("invalid_event_request_key")
	}
	stake, payload, err := normalizeIntent(&intent)
	if err != nil {
		return result, err
	}
	err = s.update(ctx, func(tx *sql.Tx, revision int64) error {
		var same bool
		err := tx.QueryRowContext(ctx, `SELECT `+orderRequestFields+`,r.intent=$3::jsonb FROM event_order_requests r
			LEFT JOIN event_journals j ON j.user_id=r.user_id AND j.request_key=r.request_key
			WHERE r.user_id=$1 AND r.request_key=$2`, user, key, payload).
			Scan(&result.RequestID, &result.Status, &result.OrderID, &result.JournalID, &result.ErrorCode, &same)
		switch err {
		case nil:
			if !same {
				return conflict("event_request_conflict")
			}
			return nil
		case sql.ErrNoRows:
		default:
			return err
		}
		fingerprint := fmt.Sprintf("%x", sha256.Sum256([]byte("order\n"+payload)))
		err = tx.QueryRowContext(ctx, `SELECT id::text,coalesce(order_id::text,''),coalesce(fingerprint=$3,false)
			FROM event_journals WHERE user_id=$1 AND request_key=$2`, user, key, fingerprint).
			Scan(&result.JournalID, &result.OrderID, &same)
		if err == nil {
			if !same || result.OrderID == "" {
				return conflict("event_request_conflict")
			}
			result.Status = "filled"
			return nil
		}
		if err != sql.ErrNoRows {
			return err
		}
		if _, err := s.admitOrder(ctx, tx, user, stake, revision, 0, intent); err != nil {
			return err
		}
		var balance int64
		if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT balance FROM event_accounts WHERE account=$1),0)`,
			userAccount(user, "event")).Scan(&balance); err != nil {
			return err
		}
		if stake > balance {
			return conflict("event_insufficient_balance")
		}
		var id int64
		err = tx.QueryRowContext(ctx, `INSERT INTO event_order_requests(user_id,request_key,intent,stake,reference_price,
			feed_id,received_at,eligible_at,deadline_at)
			SELECT $2,$3,$4::jsonb,$5,coalesce(ref.price,latest.price),latest.feed_id,statement_timestamp(),
				statement_timestamp()+interval '1 second',statement_timestamp()+interval '6 seconds'
			FROM (`+currentPrice+`) latest
			LEFT JOIN event_prices ref ON ref.id=nullif($6,'')::bigint AND ref.symbol=$1 AND ref.feed_id=latest.feed_id
				AND ref.observed_at>=statement_timestamp()-interval '5 seconds'
			WHERE ($6='' OR ref.id IS NOT NULL) RETURNING id`, intent.Symbol, user, key, payload, stake, intent.QuoteID).Scan(&id)
		if err == sql.ErrNoRows {
			return conflict("event_quote_unavailable")
		}
		if err != nil {
			return err
		}
		result = OrderRequest{RequestID: strconv.FormatInt(id, 10), Status: "pending"}
		return applyRequestRisk(ctx, tx, user, intent)
	})
	return result, err
}

func (s *Service) fillNextRequest(ctx context.Context) (bool, error) {
	var found bool
	err := s.update(ctx, func(tx *sql.Tx, revision int64) error {
		var id, user, stake int64
		var sample sql.NullInt64
		var accepted time.Time
		var raw []byte
		var key string
		var priceOK, expired, healthy bool
		err := tx.QueryRowContext(ctx, `SELECT r.id,r.user_id,r.stake,r.request_key,r.intent,p.id,statement_timestamp(),
			coalesce(abs(p.price-r.reference_price)*10000<=r.reference_price*coalesce((r.intent->>'maxDeviationBps')::int,$1),false),
			r.deadline_at<=statement_timestamp(),f.ended_at IS NULL
			FROM event_order_requests r JOIN event_feeds f ON f.id=r.feed_id
			LEFT JOIN LATERAL (
				SELECT p.id,p.price FROM event_prices p WHERE p.symbol=r.intent->>'symbol' AND p.feed_id=r.feed_id
					AND p.observed_at BETWEEN r.eligible_at AND r.deadline_at AND p.observed_at<=statement_timestamp()
				ORDER BY p.observed_at,p.id LIMIT 1
			) p ON true
			WHERE r.order_id IS NULL AND r.error_code IS NULL AND r.eligible_at<=statement_timestamp()
				AND (p.id IS NOT NULL OR r.deadline_at<=statement_timestamp() OR f.ended_at IS NOT NULL)
			ORDER BY r.eligible_at,r.id LIMIT 1`, defaultDeviationBps).
			Scan(&id, &user, &stake, &key, &raw, &sample, &accepted, &priceOK, &expired, &healthy)
		if err == sql.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		reject := func(code string, ruleID int64) error {
			_, err := tx.ExecContext(ctx, `UPDATE event_order_requests SET error_code=$2,
				exposure_rule_id=nullif($3::bigint,0),decided_at=clock_timestamp() WHERE id=$1`, id, code, ruleID)
			return err
		}
		if expired || !healthy || !sample.Valid {
			return reject("event_quote_timeout", 0)
		}
		if !priceOK {
			return reject("event_price_deviation", 0)
		}
		var intent Intent
		if err := json.Unmarshal(raw, &intent); err != nil {
			return err
		}
		_, payload, err := normalizeIntent(&intent)
		if err != nil {
			return err
		}
		market, err := s.admitOrder(ctx, tx, user, stake, revision, id, intent)
		var problem *Problem
		if errors.As(err, &problem) {
			return reject(problem.Code, 0)
		}
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "SAVEPOINT event_fill"); err != nil {
			return err
		}
		order, err := fillOrder(ctx, tx, user, stake, revision, sample.Int64, accepted, key, payload, intent, market)
		if errors.As(err, &problem) {
			if _, err := tx.ExecContext(ctx, "ROLLBACK TO SAVEPOINT event_fill"); err != nil {
				return err
			}
			var breach *exposureBreach
			if errors.As(err, &breach) {
				return reject(problem.Code, breach.ruleID)
			}
			return reject(problem.Code, 0)
		}
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE event_order_requests SET order_id=$2,decided_at=clock_timestamp() WHERE id=$1`, id, order)
		return err
	})
	return found, err
}
