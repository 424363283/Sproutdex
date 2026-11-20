package feed

import (
	"bytes"
	"compress/flate"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

type Hyperliquid struct {
	hub       *Hub
	http      *http.Client
	infoURL   string
	streamURL string
	fastBooks bool
}

func NewHyperliquid(h *Hub, testnet bool) *Hyperliquid {
	host := "api.hyperliquid.xyz"
	if testnet {
		host = "api.hyperliquid-testnet.xyz"
	}
	return &Hyperliquid{hub: h, http: &http.Client{Timeout: 8 * time.Second},
		infoURL: "https://" + host + "/info", streamURL: "wss://" + host + "/ws", fastBooks: !testnet}
}

func (t *Hyperliquid) info(ctx context.Context, payload any, out any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", t.infoURL, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := t.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("info status %d", res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(out)
}

func (t *Hyperliquid) CandleSnapshot(ctx context.Context, symbol, interval string) ([]Candle, error) {
	now := time.Now()
	window := candleDurations[interval]
	var bars []Candle
	req := map[string]any{
		"type": "candleSnapshot",
		"req": map[string]any{
			"coin": symbol, "interval": interval,
			"startTime": now.Truncate(window).Add(-(HistorySize - 1) * window).UnixMilli(),
			"endTime":   now.UnixMilli(),
		},
	}
	err := t.info(ctx, req, &bars)
	return bars, err
}

func (t *Hyperliquid) seedRecentTrades(ctx context.Context, queue <-chan string) {
	for {
		select {
		case <-ctx.Done():
			return
		case symbol := <-queue:
			var trades []Trade
			req := map[string]string{"type": "recentTrades", "coin": symbol}
			if err := t.info(ctx, req, &trades); err == nil && ctx.Err() == nil {
				t.hub.Publish("trades", symbol, trades)
			}
			timer := time.NewTimer(2 * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
	}
}

func (t *Hyperliquid) Run(ctx context.Context) {
	go t.pollCategories(ctx)
	backoff := 2 * time.Second
	var current catalog
	for ctx.Err() == nil {
		start := time.Now()
		next, err := t.loadCatalog(ctx)
		if err == nil {
			current = next
			t.hub.SetMarkets(current.markets)
		} else if ctx.Err() == nil {
			log.Printf("hyperliquid catalog: %v", err)
		}
		if len(current.markets) != 0 {
			err = t.stream(ctx, current)
			t.hub.Disconnect()
		}
		if ctx.Err() != nil {
			return
		}
		t.hub.Reconnects.Add(1)
		log.Printf("hyperliquid stream interrupted: %v", err)
		if time.Since(start) >= time.Minute {
			backoff = 2 * time.Second
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (t *Hyperliquid) stream(ctx context.Context, metadata catalog) error {
	conn, resp, err := websocket.DefaultDialer.DialContext(ctx, t.streamURL, nil)
	if err != nil {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return err
	}
	defer conn.Close()
	session, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(session, func() { _ = conn.Close() })
	defer stop()
	conn.SetReadLimit(1 << 20)
	t.hub.Connect()

	seeds := make(chan string, maxWatchedMarkets)
	go t.seedRecentTrades(session, seeds)
	go func() {
		defer conn.Close()
		if err := t.maintainSubscriptions(session, conn, seeds); err != nil && session.Err() == nil {
			log.Printf("hyperliquid subscription writer: %v", err)
		}
	}()
	go func() {
		refresh := time.NewTicker(time.Minute)
		defer refresh.Stop()
		for {
			select {
			case <-session.Done():
				return
			case <-refresh.C:
				next, err := t.loadCatalog(session)
				if err != nil {
					if session.Err() == nil {
						log.Printf("hyperliquid catalog refresh: %v", err)
					}
					continue
				}
				if !slices.Equal(metadata.markets, next.markets) || !sameUniverse(metadata, next) {
					_ = conn.Close()
					return
				}
			}
		}
	}()
	for {
		_ = conn.SetReadDeadline(time.Now().Add(55 * time.Second))
		var msg struct {
			Channel string          `json:"channel"`
			Data    json.RawMessage `json:"data"`
		}
		if err := conn.ReadJSON(&msg); err != nil {
			return err
		}
		if msg.Channel == "pac" {
			if err := t.ingestContexts(metadata, msg.Data); err != nil {
				return err
			}
		} else {
			t.ingest(msg.Channel, msg.Data)
		}
	}
}

func sameUniverse(a, b catalog) bool {
	if len(a.universe) != len(b.universe) {
		return false
	}
	for dex, symbols := range a.universe {
		if other, exists := b.universe[dex]; !exists || !slices.Equal(symbols, other) {
			return false
		}
	}
	return true
}

// Each watched market uses up to three market feeds and six candle subscriptions.
// Leave room under Hyperliquid's per-IP limit for the catalog and account streams.
const maxWatchedMarkets = 100

func (t *Hyperliquid) maintainSubscriptions(ctx context.Context, conn *websocket.Conn, seeds chan<- string) error {
	send := func(message any) error {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteJSON(message)
	}
	if err := send(map[string]any{"method": "subscribe", "subscription": map[string]string{"type": "pac"}}); err != nil {
		return err
	}
	writeMarket := func(method, symbol string) error {
		subs := []map[string]any{{"type": "l2Book", "coin": symbol}, {"type": "trades", "coin": symbol}}
		if t.fastBooks {
			subs = append(subs, map[string]any{"type": "l2Book", "coin": symbol, "fast": true})
		}
		for _, interval := range CandleIntervals {
			subs = append(subs, map[string]any{"type": "candle", "coin": symbol, "interval": interval})
		}
		for _, sub := range subs {
			if err := send(map[string]any{"method": method, "subscription": sub}); err != nil {
				return err
			}
		}
		return nil
	}

	active := make(map[string]time.Time) // most recent downstream demand
	reconcile := time.NewTicker(350 * time.Millisecond)
	ping := time.NewTicker(20 * time.Second)
	defer reconcile.Stop()
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ping.C:
			if err := send(map[string]string{"method": "ping"}); err != nil {
				return err
			}
		case now := <-reconcile.C:
			desired := t.hub.watchedMarkets()
			for _, symbol := range desired {
				if _, exists := active[symbol]; exists {
					active[symbol] = now
				}
			}
			// One subscription change per tick bounds message rate during bursts of market switches.
			removed := false
			for symbol, last := range active {
				if now.Sub(last) < 8*time.Second {
					continue
				}
				if err := writeMarket("unsubscribe", symbol); err != nil {
					return err
				}
				delete(active, symbol)
				removed = true
				break
			}
			if removed || len(active) >= maxWatchedMarkets {
				continue
			}
			for _, symbol := range desired {
				if _, exists := active[symbol]; exists {
					continue
				}
				if err := writeMarket("subscribe", symbol); err != nil {
					return err
				}
				active[symbol] = now
				select {
				case seeds <- symbol:
				default:
				}
				break
			}
		}
	}
}

func (t *Hyperliquid) ingestContexts(metadata catalog, raw json.RawMessage) error {
	var payload string
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	compressed := base64.NewDecoder(base64.StdEncoding, strings.NewReader(payload))
	plain := flate.NewReader(compressed)
	defer plain.Close()
	var dexs [][2]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(plain, 4<<20)).Decode(&dexs); err != nil {
		return fmt.Errorf("decode perp contexts: %w", err)
	}
	for _, record := range dexs {
		var dex string
		if err := json.Unmarshal(record[0], &dex); err != nil {
			return err
		}
		symbols := metadata.universe[dex]
		if len(symbols) == 0 {
			continue
		}
		var contexts []Context
		if err := json.Unmarshal(record[1], &contexts); err != nil {
			return err
		}
		t.hub.ApplyContexts(symbols, contexts)
	}
	return nil
}

func (t *Hyperliquid) ingest(channel string, raw json.RawMessage) {
	switch channel {
	case "l2Book":
		var book struct {
			Book
			Fast bool `json:"fast"`
		}
		if json.Unmarshal(raw, &book) != nil || book.Time <= 0 {
			return
		}
		for side, levels := range book.Levels {
			if levels == nil {
				book.Levels[side] = []Level{}
			} else {
				book.Levels[side] = levels[:min(len(levels), BookDepth)]
			}
		}
		kind := "book"
		if book.Fast {
			kind = "fastBook"
		}
		t.hub.Publish(kind, book.Coin, book.Book)
	case "trades":
		var trades []Trade
		if json.Unmarshal(raw, &trades) != nil {
			return
		}
		batches := make(map[string][]Trade)
		for _, trade := range trades {
			batches[trade.Coin] = append(batches[trade.Coin], trade)
		}
		for symbol, batch := range batches {
			t.hub.Publish("trades", symbol, batch)
		}
	case "candle":
		var bars []struct {
			Candle
			Symbol string `json:"s"`
		}
		// Both single updates and batches use the same candle fields.
		data := bytes.TrimSpace(raw)
		if len(data) != 0 && data[0] == '{' {
			data = slices.Concat([]byte{'['}, data, []byte{']'})
		}
		if json.Unmarshal(data, &bars) == nil {
			for _, bar := range bars {
				if candleDurations[bar.Candle.Interval] > 0 {
					t.hub.Publish("candle", bar.Symbol, bar.Candle)
				}
			}
		}
	}
}
