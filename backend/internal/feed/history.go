package feed

import (
	"context"
	"errors"
	"sort"
	"time"
)

type CandleLoader func(context.Context, string, string) ([]Candle, error)

type candleHistory struct {
	bars    []Candle
	fetched time.Time
	done    chan struct{}
	err     error
}

func normalizeInterval(interval string) string {
	if interval == "" {
		return "1m"
	}
	return interval
}

func (m *marketFeed) historyFor(interval string) *candleHistory {
	h := m.history[interval]
	if h == nil {
		h = &candleHistory{}
		m.history[interval] = h
	}
	return h
}

func (h *Hub) MergeCandles(symbol, interval string, candles []Candle) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if f := h.markets[symbol]; f != nil {
		history := f.historyFor(interval)
		for _, bar := range candles {
			bar.Interval = interval
			history.insert(bar)
		}
	}
}

// LoadCandles coalesces reads for a symbol and interval across chart clients.
func (h *Hub) LoadCandles(ctx context.Context, symbol, interval string, load CandleLoader) ([]Candle, error) {
	h.mu.Lock()
	f := h.markets[symbol]
	if f == nil {
		h.mu.Unlock()
		return nil, errors.New("market is no longer available")
	}
	history := f.historyFor(interval)
	ttl := time.Minute
	if history.err != nil {
		ttl = 5 * time.Second
	}
	if load == nil || time.Since(history.fetched) < ttl {
		bars, err := history.result()
		h.mu.Unlock()
		return bars, err
	}
	if history.done == nil {
		history.done = make(chan struct{})
		go func() {
			upstream, cancel := context.WithTimeout(context.WithoutCancel(ctx), 9*time.Second)
			defer cancel()
			bars, err := load(upstream, symbol, interval)
			h.mu.Lock()
			defer h.mu.Unlock()
			for _, bar := range bars {
				bar.Interval = interval
				history.insert(bar)
			}
			history.err = err
			history.fetched = time.Now()
			close(history.done)
			history.done = nil
		}()
	}
	done := history.done
	h.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-done:
		h.mu.Lock()
		defer h.mu.Unlock()
		return history.result()
	}
}

func (h *candleHistory) result() ([]Candle, error) {
	if h.err != nil && len(h.bars) < 2 {
		return nil, h.err
	}
	return append([]Candle{}, h.bars...), nil
}

func (h *candleHistory) insert(candle Candle) bool {
	if candle.OpenTime <= 0 {
		return false
	}
	i := sort.Search(len(h.bars), func(i int) bool { return h.bars[i].OpenTime >= candle.OpenTime })
	if i < len(h.bars) && h.bars[i].OpenTime == candle.OpenTime {
		if h.bars[i].Trades > candle.Trades || h.bars[i] == candle {
			return false
		}
		h.bars[i] = candle
		return true
	}
	if i == 0 && len(h.bars) == HistorySize {
		return false
	}
	h.bars = append(h.bars, Candle{})
	copy(h.bars[i+1:], h.bars[i:])
	h.bars[i] = candle
	if len(h.bars) > HistorySize {
		copy(h.bars, h.bars[1:])
		h.bars = h.bars[:HistorySize]
	}
	return true
}
