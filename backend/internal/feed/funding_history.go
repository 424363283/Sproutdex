package feed

import (
	"context"
	"errors"
	"time"
)

const fundingLookback = 30 * 24 * time.Hour

type FundingRate struct {
	Time int64  `json:"time"`
	Rate string `json:"fundingRate"`
}

type FundingRateLoader func(context.Context, string) ([]FundingRate, error)

type fundingHistory struct {
	rates   []FundingRate
	fetched time.Time
	done    chan struct{}
	err     error
}

// LoadFundingRates shares completed and in-flight history reads per market.
func (h *Hub) LoadFundingRates(ctx context.Context, symbol string, load FundingRateLoader) ([]FundingRate, error) {
	h.mu.Lock()
	market := h.markets[symbol]
	if market == nil {
		h.mu.Unlock()
		return nil, errors.New("market is no longer available")
	}
	history := &market.fundingHistory
	ttl := 75 * time.Second
	if history.err != nil {
		ttl = 5 * time.Second
	}
	if time.Since(history.fetched) < ttl {
		rates, err := history.rates, history.err
		h.mu.Unlock()
		return rates, err
	}
	if history.done == nil {
		history.done = make(chan struct{})
		go func() {
			upstream, cancel := context.WithTimeout(context.WithoutCancel(ctx), 16*time.Second)
			defer cancel()
			rates, err := load(upstream, symbol)
			h.mu.Lock()
			defer h.mu.Unlock()
			history.rates, history.err, history.fetched = rates, err, time.Now()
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
		return history.rates, history.err
	}
}

func (t *Hyperliquid) FundingHistory(ctx context.Context, symbol string) ([]FundingRate, error) {
	now := time.Now()
	start, end := now.Add(-fundingLookback).UnixMilli(), now.UnixMilli()
	rates := make([]FundingRate, 0, 720)
	for start <= end {
		var page []FundingRate
		err := t.info(ctx, map[string]any{
			"type": "fundingHistory", "coin": symbol, "startTime": start, "endTime": end,
		}, &page)
		if err != nil {
			return nil, err
		}
		last := start - 1
		for _, rate := range page {
			if rate.Time >= start && rate.Time <= end {
				rates = append(rates, rate)
				last = max(last, rate.Time)
			}
		}
		if len(page) < 500 {
			break
		}
		if last < start {
			return nil, errors.New("funding history did not advance")
		}
		start = last + 1
	}
	return rates, nil
}
