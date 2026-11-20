package feed

import (
	"cmp"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

type packet struct {
	message  *websocket.PreparedMessage
	ingested time.Time
}

func encode(kind, symbol string, at time.Time, data any) (packet, error) {
	bytes, err := json.Marshal(Frame{Type: kind, Symbol: symbol, Time: at.UnixMilli(), Data: data})
	if err != nil {
		return packet{}, err
	}
	msg, err := websocket.NewPreparedMessage(websocket.TextMessage, bytes)
	return packet{message: msg, ingested: at}, err
}

type client struct {
	queue chan packet
	done  chan struct{}
}

type marketFeed struct {
	clients        map[*client]struct{}
	snapshots      map[string]packet
	history        map[string]*candleHistory
	fundingHistory fundingHistory
	bookSnapshots  map[bookPrecision]*bookSnapshot
	trades         []Trade
	context        *Context
	lastBook       time.Time
	stale          bool
}

type Hub struct {
	mu               sync.Mutex
	markets          map[string]*marketFeed
	metadata         []Market
	categories       map[string]string
	summaryEpoch     atomic.Uint64
	connected        bool
	clients          int
	lastDepthFetch   time.Time
	Reconnects       atomic.Uint64
	SlowClients      atomic.Uint64
	Writes           atomic.Uint64
	WriteNanoseconds atomic.Uint64
}

func NewHub() *Hub {
	return &Hub{markets: make(map[string]*marketFeed)}
}

func (h *Hub) SetMarkets(markets []Market) {
	h.mu.Lock()
	defer h.mu.Unlock()
	active := make(map[string]*marketFeed, len(markets))
	for _, market := range markets {
		f := h.markets[market.Symbol]
		if f == nil {
			f = &marketFeed{clients: make(map[*client]struct{}), snapshots: make(map[string]packet), history: make(map[string]*candleHistory), stale: true}
		}
		active[market.Symbol] = f
	}
	for symbol, f := range h.markets {
		if _, ok := active[symbol]; !ok {
			for c := range f.clients {
				h.remove(f, c)
			}
		}
	}
	h.markets = active
	h.metadata = slices.Clone(markets)
	h.summaryEpoch.Add(1)
}

func (h *Hub) marketSymbol(symbol string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.markets[symbol]; ok {
		return symbol, true
	}
	if !strings.Contains(symbol, ":") {
		symbol = strings.ToUpper(symbol)
		_, ok := h.markets[symbol]
		return symbol, ok
	}
	return "", false
}

func (h *Hub) watchedMarkets() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var symbols []string
	for _, market := range h.metadata {
		if market.Symbol == "BTC" || len(h.markets[market.Symbol].clients) != 0 {
			symbols = append(symbols, market.Symbol)
		}
	}
	return symbols
}

func (h *Hub) SetCategories(categories map[string]string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.categories = categories
}

func (h *Hub) Markets() []Market {
	h.mu.Lock()
	defer h.mu.Unlock()
	markets := append([]Market{}, h.metadata...)
	for i := range markets {
		markets[i].Category = h.categories[markets[i].Symbol]
	}
	return markets
}

func (h *Hub) Summaries() []MarketSummary {
	h.mu.Lock()
	defer h.mu.Unlock()

	summaries := make([]MarketSummary, 0, len(h.metadata))
	for _, market := range h.metadata {
		summary := MarketSummary{Symbol: market.Symbol}
		if f := h.markets[market.Symbol]; f != nil && h.connected {
			summary.Context = f.context
			if len(f.trades) != 0 {
				summary.Last = f.trades[0].Price
			}
		}
		summaries = append(summaries, summary)
	}
	return summaries
}

func (h *Hub) Connect() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.connected = true
	h.summaryEpoch.Add(1)
}

func (h *Hub) Disconnect() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.connected = false
	h.summaryEpoch.Add(1)
	for symbol, f := range h.markets {
		delete(f.snapshots, "book")
		delete(f.snapshots, "fastBook")
		delete(f.snapshots, "context")
		f.trades = nil
		f.context = nil
		for _, interval := range CandleIntervals {
			delete(f.snapshots, "candle/"+interval)
		}
		for _, history := range f.history {
			history.fetched = time.Time{}
		}
		f.lastBook = time.Time{}
		h.setStale(f, symbol, true)
	}
}

func (h *Hub) Expire(now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for symbol, f := range h.markets {
		if !f.lastBook.IsZero() && now.Sub(f.lastBook) >= StaleAfter {
			h.setStale(f, symbol, true)
		}
	}
}

func (h *Hub) setStale(f *marketFeed, symbol string, stale bool) {
	if f.stale == stale {
		return
	}
	f.stale = stale
	p, err := encode("status", symbol, time.Now(), Status{Stale: stale})
	if err == nil {
		h.broadcast(f, p)
	}
}

// ApplyContexts applies the missing-field patches in the upstream perpetual context stream.
func (h *Hub) ApplyContexts(symbols []string, patches []Context) {
	if len(symbols) != len(patches) {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.connected {
		return
	}
	for i, symbol := range symbols {
		f := h.markets[symbol]
		delta := patches[i]
		if f == nil || delta == (Context{}) {
			continue
		}
		next := delta
		if f.context != nil {
			fillContext(&next, *f.context)
			if next == *f.context {
				continue
			}
		}
		f.context = &next
		if len(f.clients) > 0 {
			if p, err := encode("context", symbol, time.Now(), next); err == nil {
				h.broadcast(f, p)
			}
		}
	}
}

func fillContext(next *Context, old Context) {
	fields := [...]*string{&next.OpenInterest, &next.Mark, &next.Oracle, &next.Funding, &next.PreviousDay, &next.DayVolume}
	previous := [...]string{old.OpenInterest, old.Mark, old.Oracle, old.Funding, old.PreviousDay, old.DayVolume}
	for i, field := range fields {
		if *field == "" {
			*field = previous[i]
		}
	}
}

func (h *Hub) Publish(kind, symbol string, data any) {
	p, err := encode(kind, symbol, time.Now(), data)
	if err != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	f := h.markets[symbol]
	if f == nil || !h.connected {
		return
	}
	switch kind {
	case "book", "fastBook":
		f.lastBook = p.ingested
	case "trades":
		batch, ok := data.([]Trade)
		if !ok || len(batch) == 0 {
			return
		}
		f.trades = mergeRecentTrades(f.trades, batch)
		h.broadcast(f, p)
		return
	case "context":
		context, ok := data.(Context)
		if !ok {
			return
		}
		f.context = &context
	case "candle":
		bar, ok := data.(Candle)
		if !ok {
			return
		}
		interval := normalizeInterval(bar.Interval)
		if candleDurations[interval] == 0 || !f.historyFor(interval).insert(bar) {
			return
		}
		kind = "candle/" + interval
	}
	f.snapshots[kind] = p
	h.broadcast(f, p)
	if kind == "book" || kind == "fastBook" {
		h.setStale(f, symbol, false)
	}
}

func mergeRecentTrades(current, batch []Trade) []Trade {
	type tradeKey struct{ time, id int64 }
	merged := make([]Trade, 0, len(current)+len(batch))
	seen := make(map[tradeKey]struct{}, cap(merged))
	for _, trades := range [][]Trade{current, batch} {
		for _, trade := range trades {
			key := tradeKey{time: trade.Time, id: trade.ID}
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			merged = append(merged, trade)
		}
	}
	slices.SortStableFunc(merged, func(a, b Trade) int { return cmp.Compare(b.Time, a.Time) })
	return merged[:min(len(merged), 50)]
}

func (h *Hub) broadcast(f *marketFeed, p packet) {
	for c := range f.clients {
		select {
		case c.queue <- p:
		default:
			h.remove(f, c)
			h.SlowClients.Add(1)
		}
	}
}

func (h *Hub) subscribe(symbol string) *client {
	h.mu.Lock()
	defer h.mu.Unlock()
	f := h.markets[symbol]
	if f == nil || h.clients >= 4096 {
		return nil
	}
	c := &client{queue: make(chan packet, 32), done: make(chan struct{})}
	initial, err := encode("status", symbol, time.Now(), Status{Stale: f.stale})
	if err != nil {
		return nil
	}
	c.queue <- initial
	if len(f.trades) != 0 {
		if tape, err := encode("trades", symbol, time.Now(), f.trades); err == nil {
			c.queue <- tape
		}
	}
	if f.context != nil {
		if latest, err := encode("context", symbol, time.Now(), *f.context); err == nil {
			c.queue <- latest
		}
	}
	initialKinds := []string{"book", "fastBook"}
	for _, interval := range CandleIntervals {
		initialKinds = append(initialKinds, "candle/"+interval)
	}
	for _, kind := range initialKinds {
		if latest, ok := f.snapshots[kind]; ok {
			c.queue <- latest
		}
	}
	f.clients[c] = struct{}{}
	h.clients++
	return c
}

func (h *Hub) unsubscribe(symbol string, c *client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if f := h.markets[symbol]; f != nil {
		h.remove(f, c)
	}
}

func (h *Hub) remove(f *marketFeed, c *client) {
	if _, exists := f.clients[c]; exists {
		delete(f.clients, c)
		h.clients--
		close(c.done)
	}
}

func (h *Hub) ready() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.connected || len(h.metadata) == 0 {
		return false
	}
	for _, market := range h.metadata {
		if f := h.markets[market.Symbol]; f != nil && !f.stale {
			return true
		}
	}
	return false
}
