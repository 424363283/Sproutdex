package feed

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"vector-perps/backend/internal/funding"
)

type Server struct {
	Hub          *Hub
	Mode         string
	History      CandleLoader
	FundingRates FundingRateLoader
	BookSnapshot BookLoader
	ServiceFee   *ServiceFee
	Funding      *funding.QuoteService
	Published    *PublishedConfig
}

type ServiceFee struct {
	Recipient     string `json:"recipient"`
	RateTenthsBps int    `json:"rateTenthsBps"`
}

func (s Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/markets", s.markets)
	mux.HandleFunc("GET /v1/trading-config", s.tradingConfig)
	mux.HandleFunc("POST /v1/funding/quote", s.fundingQuote)
	mux.HandleFunc("GET /v1/funding/withdrawable", s.withdrawalAvailability)
	mux.HandleFunc("GET /v1/market-summaries", marketSummaries(s.Hub))
	mux.HandleFunc("GET /v1/markets/{symbol}/candles", s.candles)
	mux.HandleFunc("GET /v1/markets/{symbol}/funding-history", s.fundingHistory)
	mux.HandleFunc("GET /v1/markets/{symbol}/book", s.book)
	mux.HandleFunc("GET /v1/ws", s.stream)
	mux.HandleFunc("GET /metrics", s.metrics)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		if !s.Hub.ready() {
			reply(w, http.StatusServiceUnavailable, map[string]bool{"ready": false})
			return
		}
		reply(w, http.StatusOK, map[string]bool{"ready": true})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expected := r.Header.Get("X-DEX-Mode")
		if r.URL.Path == "/v1/ws" {
			expected = r.URL.Query().Get("mode")
		}
		if expected != "" && expected != s.Mode {
			reply(w, http.StatusConflict, map[string]string{"error": "network_mismatch"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (s Server) markets(w http.ResponseWriter, _ *http.Request) {
	markets := s.Hub.Markets()
	status := http.StatusOK
	if len(markets) == 0 {
		status = http.StatusServiceUnavailable
	}
	reply(w, status, struct {
		Mode    string   `json:"mode"`
		Markets []Market `json:"markets"`
	}{s.Mode, markets})
}

func (s Server) candles(w http.ResponseWriter, r *http.Request) {
	symbol, exists := s.Hub.marketSymbol(r.PathValue("symbol"))
	if !exists {
		reply(w, http.StatusNotFound, map[string]string{"error": "unknown_symbol"})
		return
	}
	interval := normalizeInterval(r.URL.Query().Get("interval"))
	if candleDurations[interval] == 0 {
		reply(w, http.StatusBadRequest, map[string]string{"error": "unsupported_interval"})
		return
	}
	bars, err := s.Hub.LoadCandles(r.Context(), symbol, interval, s.History)
	if err != nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "history_unavailable"})
		return
	}
	reply(w, http.StatusOK, bars)
}

func (s Server) book(w http.ResponseWriter, r *http.Request) {
	symbol, exists := s.Hub.marketSymbol(r.PathValue("symbol"))
	if !exists {
		reply(w, http.StatusNotFound, map[string]string{"error": "unknown_symbol"})
		return
	}
	query := r.URL.Query()
	precision := bookPrecision{query.Get("nSigFigs"), query.Get("mantissa")}
	if !precision.valid() {
		reply(w, http.StatusBadRequest, map[string]string{"error": "unsupported_book_precision"})
		return
	}
	if s.BookSnapshot == nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "book_unavailable"})
		return
	}
	book, err := s.Hub.loadBook(r.Context(), symbol, precision, s.BookSnapshot)
	if err != nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "book_unavailable"})
		return
	}
	reply(w, http.StatusOK, book)
}

func (s Server) fundingHistory(w http.ResponseWriter, r *http.Request) {
	symbol, exists := s.Hub.marketSymbol(r.PathValue("symbol"))
	if !exists {
		reply(w, http.StatusNotFound, map[string]string{"error": "unknown_symbol"})
		return
	}
	if s.FundingRates == nil {
		reply(w, http.StatusOK, []FundingRate{})
		return
	}
	rates, err := s.Hub.LoadFundingRates(r.Context(), symbol, s.FundingRates)
	if err != nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "funding_history_unavailable"})
		return
	}
	reply(w, http.StatusOK, rates)
}

func reply(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		u, err := url.Parse(origin)
		return err == nil && (u.Scheme == "https" || u.Scheme == "http") && strings.EqualFold(u.Host, r.Host)
	},
}

func (s Server) stream(w http.ResponseWriter, r *http.Request) {
	symbol, exists := s.Hub.marketSymbol(r.URL.Query().Get("symbol"))
	if !exists {
		reply(w, http.StatusBadRequest, map[string]string{"error": "unknown_symbol"})
		return
	}
	c := s.Hub.subscribe(symbol)
	if c == nil {
		reply(w, http.StatusServiceUnavailable, map[string]string{"error": "connection_limit"})
		return
	}
	defer s.Hub.unsubscribe(symbol, c)
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(1024)
	_ = conn.SetReadDeadline(time.Now().Add(45 * time.Second))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	go func() {
		defer s.Hub.unsubscribe(symbol, c)
		for {
			if _, _, err := conn.NextReader(); err != nil {
				return
			}
		}
	}()

	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-c.done:
			return
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-c.done:
			return
		case p := <-c.queue:
			_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if err := conn.WritePreparedMessage(p.message); err != nil {
				return
			}
			s.Hub.Writes.Add(1)
			s.Hub.WriteNanoseconds.Add(uint64(time.Since(p.ingested).Nanoseconds()))
		case <-ping.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
				return
			}
		}
	}
}

func (s Server) metrics(w http.ResponseWriter, _ *http.Request) {
	h := s.Hub
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	h.mu.Lock()
	connected := 0
	if h.connected {
		connected = 1
	}
	fmt.Fprintf(w, "vector_upstream_connected %d\nvector_ws_clients %d\n", connected, h.clients)
	for _, market := range h.metadata {
		symbol := market.Symbol
		f := h.markets[symbol]
		age := -1.0
		if !f.lastBook.IsZero() {
			age = time.Since(f.lastBook).Seconds()
		}
		fmt.Fprintf(w, "vector_book_age_seconds{symbol=%q} %.3f\n", symbol, age)
	}
	h.mu.Unlock()
	fmt.Fprintf(w, "vector_upstream_reconnects_total %d\nvector_slow_clients_total %d\nvector_ws_write_seconds_count %d\nvector_ws_write_seconds_sum %.6f\n",
		h.Reconnects.Load(), h.SlowClients.Load(), h.Writes.Load(), float64(h.WriteNanoseconds.Load())/1e9)
}
