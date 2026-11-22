package events

import (
	"context"
	"database/sql/driver"
	"log/slog"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	oracleURL = "wss://api.hyperliquid.xyz/ws"
	feedLock  = 1919202877
)

func (s *Service) Run(ctx context.Context, log *slog.Logger) {
	go s.runQuotes(ctx, log)
	go s.runPartnerCredits(ctx, log)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	requests := time.NewTicker(200 * time.Millisecond)
	defer requests.Stop()
	prune := time.NewTicker(5 * time.Minute)
	defer prune.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-requests.C:
			for range 32 {
				job, cancel := context.WithTimeout(ctx, 5*time.Second)
				found, err := s.fillNextRequest(job)
				cancel()
				if err != nil && ctx.Err() == nil {
					log.Error("event order execution", "error", err)
				}
				if err != nil || !found {
					break
				}
			}
		case <-tick.C:
			for range 32 {
				job, cancel := context.WithTimeout(ctx, 5*time.Second)
				found, err := s.settleOne(job)
				cancel()
				if err != nil && ctx.Err() == nil {
					log.Error("event settlement", "error", err)
				}
				if err != nil || !found {
					break
				}
			}
		case <-prune.C:
			job, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := s.prunePrices(job)
			cancel()
			if err != nil && ctx.Err() == nil {
				log.Error("prune event quotes", "error", err)
			}
		}
	}
}

func (s *Service) prunePrices(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM event_prices WHERE id IN (
		SELECT p.id FROM event_prices p WHERE p.observed_at<statement_timestamp()-interval '24 hours'
		AND NOT EXISTS (SELECT 1 FROM event_orders o WHERE o.entry_sample=p.id)
		AND NOT EXISTS (SELECT 1 FROM event_orders o WHERE o.close_sample=p.id)
		AND NOT EXISTS (SELECT 1 FROM event_orders o WHERE o.next_sample=p.id)
		AND NOT EXISTS (SELECT 1 FROM event_orders o WHERE o.outcome IS NULL AND o.symbol=p.symbol
			AND o.expires_at BETWEEN p.observed_at-interval '5 seconds' AND p.observed_at+interval '5 seconds')
		ORDER BY p.observed_at LIMIT 20000)`)
	return err
}

func (s *Service) runQuotes(ctx context.Context, log *slog.Logger) {
	for ctx.Err() == nil {
		if err := s.collect(ctx); err != nil && ctx.Err() == nil {
			log.Warn("event oracle disconnected", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (s *Service) collect(ctx context.Context) error {
	db, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	var leader bool
	lock := feedLock
	if s.cash {
		lock++
	}
	if err := db.QueryRowContext(ctx, "SELECT pg_try_advisory_lock($1)", lock).Scan(&leader); err != nil || !leader {
		return err
	}
	defer func() {
		stop, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if _, err := db.ExecContext(stop, "SELECT pg_advisory_unlock($1)", lock); err != nil {
			// Discard the physical session if it might still hold the lock.
			_ = db.Raw(func(any) error { return driver.ErrBadConn })
		}
	}()
	if _, err := db.ExecContext(ctx, "UPDATE event_feeds SET ended_at=clock_timestamp() WHERE ended_at IS NULL"); err != nil {
		return err
	}
	conn, response, err := websocket.DefaultDialer.DialContext(ctx, oracleURL, nil)
	if err != nil {
		if response != nil {
			response.Body.Close()
		}
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	conn.SetReadLimit(128 << 10)
	if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	for _, asset := range eventAssets {
		if err := conn.WriteJSON(map[string]any{
			"method": "subscribe", "subscription": map[string]string{"type": "activeAssetCtx", "coin": asset.OracleSymbol},
		}); err != nil {
			return err
		}
	}
	var epoch int64
	if err := db.QueryRowContext(ctx, "INSERT INTO event_feeds DEFAULT VALUES RETURNING id").Scan(&epoch); err != nil {
		return err
	}
	defer func() {
		stop, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = db.ExecContext(stop, "UPDATE event_feeds SET ended_at=clock_timestamp() WHERE id=$1", epoch)
	}()

	for {
		var message struct {
			Channel string `json:"channel"`
			Data    struct {
				Coin string `json:"coin"`
				Ctx  struct {
					Oracle string `json:"oraclePx"`
				} `json:"ctx"`
			} `json:"data"`
		}
		if err := conn.SetReadDeadline(time.Now().Add(12 * time.Second)); err != nil {
			return err
		}
		if err := conn.ReadJSON(&message); err != nil {
			return err
		}
		symbol, price := symbolForOracle(message.Data.Coin), message.Data.Ctx.Oracle
		if message.Channel != "activeAssetCtx" || symbol == "" || !pricePattern.MatchString(price) || strings.Trim(price, "0.") == "" {
			continue
		}
		sample, cancel := context.WithTimeout(ctx, 3*time.Second)
		_, err := db.ExecContext(sample, "INSERT INTO event_prices(feed_id,symbol,price) VALUES ($1,$2,$3::numeric)", epoch, symbol, price)
		cancel()
		if err != nil {
			return err
		}
	}
}
