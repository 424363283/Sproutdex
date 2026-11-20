package feed

import (
	"context"
	"errors"
	"strconv"
	"time"
)

type BookLoader func(ctx context.Context, symbol string, significantFigures, mantissa int) (Book, error)

type bookPrecision struct {
	figures  string
	mantissa string
}

func (p bookPrecision) valid() bool {
	switch p.figures {
	case "":
		return p.mantissa == ""
	case "5":
		return p.mantissa == "" || p.mantissa == "2" || p.mantissa == "5"
	case "2", "3", "4":
		return p.mantissa == ""
	}
	return false
}

type bookSnapshot struct {
	book    Book
	err     error
	fetched time.Time
	pending chan struct{}
}

// Clients viewing the same market and precision share one short-lived upstream snapshot.
func (h *Hub) loadBook(ctx context.Context, symbol string, precision bookPrecision, load BookLoader) (Book, error) {
	h.mu.Lock()
	market := h.markets[symbol]
	if market == nil {
		h.mu.Unlock()
		return Book{}, errors.New("market is no longer available")
	}
	if market.bookSnapshots == nil {
		market.bookSnapshots = make(map[bookPrecision]*bookSnapshot)
	}
	entry := market.bookSnapshots[precision]
	if entry == nil {
		entry = &bookSnapshot{}
		market.bookSnapshots[precision] = entry
	}
	raw := precision.figures == ""
	ttl := 4 * time.Second
	if raw {
		ttl = 2 * time.Second
	}
	now := time.Now()
	if now.Sub(entry.fetched) < ttl {
		book, err := entry.book, entry.err
		h.mu.Unlock()
		return book, err
	}
	if entry.pending == nil {
		if raw {
			// A gateway-wide budget limits extra depth reads across all markets.
			if now.Sub(h.lastDepthFetch) < 500*time.Millisecond {
				h.mu.Unlock()
				return Book{}, errors.New("depth refresh rate limited")
			}
			h.lastDepthFetch = now
		}
		entry.pending = make(chan struct{})
		go func() {
			upstream, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			figures, _ := strconv.Atoi(precision.figures)
			mantissa, _ := strconv.Atoi(precision.mantissa)
			book, err := load(upstream, symbol, figures, mantissa)
			h.mu.Lock()
			entry.book, entry.err, entry.fetched = book, err, time.Now()
			close(entry.pending)
			entry.pending = nil
			h.mu.Unlock()
		}()
	}
	pending := entry.pending
	h.mu.Unlock()
	select {
	case <-ctx.Done():
		return Book{}, ctx.Err()
	case <-pending:
		h.mu.Lock()
		defer h.mu.Unlock()
		return entry.book, entry.err
	}
}

func (t *Hyperliquid) BookSnapshot(ctx context.Context, symbol string, figures, mantissa int) (Book, error) {
	req := map[string]any{"type": "l2Book", "coin": symbol}
	if figures != 0 {
		req["nSigFigs"] = figures
	}
	if mantissa != 0 {
		req["mantissa"] = mantissa
	}
	var book Book
	if err := t.info(ctx, req, &book); err != nil {
		return Book{}, err
	}
	if book.Coin != symbol || book.Time <= 0 {
		return Book{}, errors.New("unexpected order book snapshot")
	}
	for side, levels := range book.Levels {
		book.Levels[side] = append([]Level{}, levels[:min(len(levels), BookDepth)]...)
	}
	return book, nil
}
