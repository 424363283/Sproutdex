package feed

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func testHub() *Hub {
	h := NewHub()
	h.SetMarkets([]Market{{Symbol: "BTC", AssetID: 3, SizeDecimals: 5, MaxLeverage: 40, Quote: "USDC"}})
	return h
}

func TestGatewayRejectsMarketRequestsFromAnotherNetwork(t *testing.T) {
	handler := (Server{Hub: testHub(), Mode: "mainnet"}).Handler()
	for _, path := range []string{"/v1/ws?symbol=BTC&mode=testnet", "/v1/markets/BTC/candles", "/v1/market-summaries"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("X-DEX-Mode", "testnet")
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != http.StatusConflict {
			t.Fatalf("%s returned %d, expected network conflict", path, res.Code)
		}
	}
}

func TestAggregatedBookUsesPrecisionAndSharesSnapshots(t *testing.T) {
	type request struct {
		symbol            string
		figures, mantissa int
	}
	calls := make(chan request, 4)
	load := func(_ context.Context, symbol string, figures, mantissa int) (Book, error) {
		calls <- request{symbol, figures, mantissa}
		return Book{Coin: symbol, Time: 123, Levels: [2][]Level{{{Price: "63000", Size: "1", Count: 2}}, {}}}, nil
	}
	handler := (Server{Hub: testHub(), Mode: "mainnet", BookSnapshot: load}).Handler()
	get := func(path string) *httptest.ResponseRecorder {
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
		return res
	}
	for i := 0; i < 2; i++ {
		res := get("/v1/markets/btc/book?nSigFigs=5&mantissa=2")
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"px":"63000"`) {
			t.Fatalf("unexpected aggregation response: %d %s", res.Code, res.Body.String())
		}
	}
	if res := get("/v1/markets/BTC/book?nSigFigs=4"); res.Code != http.StatusOK {
		t.Fatalf("another precision returned %d", res.Code)
	}
	if res := get("/v1/markets/BTC/book?nSigFigs=4&mantissa=2"); res.Code != http.StatusBadRequest {
		t.Fatalf("invalid precision returned %d", res.Code)
	}
	if res := get("/v1/markets/ETH/book?nSigFigs=4"); res.Code != http.StatusNotFound {
		t.Fatalf("unlisted market returned %d", res.Code)
	}
	for i := 0; i < 2; i++ {
		if res := get("/v1/markets/BTC/book"); res.Code != http.StatusOK {
			t.Fatalf("unaggregated book returned %d", res.Code)
		}
	}
	if res := get("/v1/markets/BTC/book?mantissa=2"); res.Code != http.StatusBadRequest {
		t.Fatalf("mantissa without a precision returned %d", res.Code)
	}
	if len(calls) != 3 {
		t.Fatalf("expected three distinct upstream snapshots, got %d", len(calls))
	}
	if first, second := <-calls, <-calls; first != (request{"BTC", 5, 2}) || second != (request{"BTC", 4, 0}) {
		t.Fatalf("unexpected upstream precision: %+v %+v", first, second)
	}
	if raw := <-calls; raw != (request{"BTC", 0, 0}) {
		t.Fatalf("unexpected raw book request: %+v", raw)
	}
}

func TestSlowClientIsEvictedAndOtherClientsReceiveSnapshots(t *testing.T) {
	h := testHub()
	h.Connect()
	slow := h.subscribe("BTC")
	fast := h.subscribe("BTC")
	<-fast.queue
	for i := range 40 {
		h.Publish("book", "BTC", Book{Coin: "BTC", Time: int64(i)})
		<-fast.queue
		if i == 0 {
			<-fast.queue // fresh status follows the first book
		}
	}
	select {
	case <-slow.done:
	default:
		t.Fatal("slow subscriber remained connected")
	}
	if h.SlowClients.Load() != 1 || h.clients != 1 {
		t.Fatalf("slow=%d live=%d", h.SlowClients.Load(), h.clients)
	}
}

func TestHistoryMergeKeepsLiveVersionAndBoundsHistory(t *testing.T) {
	h := testHub()
	h.Connect()
	for i := range 350 {
		h.Publish("candle", "BTC", Candle{OpenTime: int64(i + 1), Trades: 100, Close: "10"})
	}
	h.MergeCandles("BTC", "1m", []Candle{{OpenTime: 350, Trades: 99, Close: "9"}, {OpenTime: 1, Trades: 99}})
	bars, err := h.LoadCandles(context.Background(), "BTC", "1m", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(bars) != 300 || bars[0].OpenTime != 51 || bars[299].Close != "10" {
		t.Fatalf("incorrect candles after reconnect: len=%d first=%+v last=%+v", len(bars), bars[0], bars[len(bars)-1])
	}
}

func TestDownstreamWebSocketReportsStaleAndResumes(t *testing.T) {
	h := testHub()
	h.Connect()
	h.SetMarkets([]Market{{Symbol: "BTC", AssetID: 3, SizeDecimals: 5, MaxLeverage: 40}})
	s := httptest.NewServer(Server{Hub: h, Mode: "testnet"}.Handler())
	defer s.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+"/v1/ws?symbol=BTC", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	readFrame := func(kind string) json.RawMessage {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		var msg struct {
			Type string          `json:"type"`
			Data json.RawMessage `json:"data"`
		}
		if err := conn.ReadJSON(&msg); err != nil || msg.Type != kind {
			t.Fatalf("expected %s, got %s (%v)", kind, msg.Type, err)
		}
		return msg.Data
	}
	status := func(stale bool) {
		t.Helper()
		var state Status
		err := json.Unmarshal(readFrame("status"), &state)
		if err != nil || state.Stale != stale {
			t.Fatalf("expected stale=%t, got %#v (%v)", stale, state, err)
		}
	}
	status(true)
	h.Publish("book", "BTC", Book{Coin: "BTC", Time: 1})
	readFrame("book")
	status(false)
	h.Disconnect()
	status(true)
	resp, err := http.Get(s.URL + "/readyz")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 503 {
		t.Errorf("expected not-ready after disconnect, got %d", resp.StatusCode)
	}
	h.Connect()
	h.Publish("book", "BTC", Book{Coin: "BTC", Time: 2})
	readFrame("book")
	status(false)
	h.Expire(time.Now().Add(StaleAfter))
	status(true)
}

func TestCandleHistoryCachesEachIntervalSeparately(t *testing.T) {
	h := testHub()
	h.Connect()
	h.Publish("candle", "BTC", Candle{Interval: "1m", OpenTime: 300000, Close: "1"})
	h.Publish("candle", "BTC", Candle{Interval: "5m", OpenTime: 300000, Trades: 4, Close: "6"})

	var requests []string
	load := func(_ context.Context, symbol, interval string) ([]Candle, error) {
		requests = append(requests, symbol+"/"+interval)
		return []Candle{{OpenTime: 300000, Close: "2"}, {OpenTime: 600000, Close: "9"}}, nil
	}
	api := httptest.NewServer(Server{Hub: h, Mode: "testnet", History: load}.Handler())
	defer api.Close()
	read := func(query string) []Candle {
		t.Helper()
		res, err := http.Get(api.URL + "/v1/markets/BTC/candles" + query)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("candles status %d", res.StatusCode)
		}
		var data []Candle
		if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
			t.Fatal(err)
		}
		return data
	}
	bars := read("?interval=5m")
	if len(bars) != 2 || bars[0].Close != "6" || bars[1].Interval != "5m" {
		t.Fatalf("unexpected five-minute candles: %+v", bars)
	}
	read("?interval=5m")
	bars = read("")
	if len(bars) != 2 || bars[0].Close != "2" || bars[0].Interval != "1m" || len(requests) != 2 {
		t.Fatalf("history wasn't isolated or cached: %+v %+v", bars, requests)
	}
}

func TestNewSubscriberReceivesMergedRecentTrades(t *testing.T) {
	h := testHub()
	h.Connect()
	newer := Trade{Coin: "BTC", Time: 200, ID: 2, Price: "200"}
	older := Trade{Coin: "BTC", Time: 100, ID: 1, Price: "100"}
	h.Publish("trades", "BTC", []Trade{newer})
	h.Publish("trades", "BTC", []Trade{older, newer})

	s := httptest.NewServer(Server{Hub: h, Mode: "testnet"}.Handler())
	defer s.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(s.URL, "http")+"/v1/ws?symbol=BTC", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	var tape struct {
		Type string  `json:"type"`
		Data []Trade `json:"data"`
	}
	if err := conn.ReadJSON(&tape); err != nil {
		t.Fatal(err)
	}
	if tape.Type != "trades" || len(tape.Data) != 2 || tape.Data[0] != newer || tape.Data[1] != older {
		t.Fatalf("unexpected replay: %+v", tape)
	}
}

func TestMarketSummariesUseLatestTradesAndClearOnDisconnect(t *testing.T) {
	h := testHub()
	h.SetMarkets([]Market{{Symbol: "DOGE", AssetID: 173, MaxLeverage: 10}})
	h.Connect()
	h.Publish("trades", "DOGE", []Trade{
		{Coin: "DOGE", Price: "0.0582", Time: 1, ID: 1},
		{Coin: "DOGE", Price: "0.0583", Time: 2, ID: 2},
	})
	h.Publish("context", "DOGE", Context{Mark: "0.0584", DayVolume: "150000"})

	handler := (Server{Hub: h, Mode: "testnet"}).Handler()
	read := func() MarketSummary {
		t.Helper()
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/v1/market-summaries", nil))
		var data []MarketSummary
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &data) != nil || len(data) != 1 {
			t.Fatalf("unexpected market summaries response: %d %s", res.Code, res.Body.String())
		}
		return data[0]
	}

	row := read()
	if row.Symbol != "DOGE" || row.Last != "0.0583" || row.Context == nil || row.Context.Mark != "0.0584" {
		t.Fatalf("wrong current summary: %+v", row)
	}
	h.Disconnect()
	if row := read(); row.Last != "" || row.Context != nil {
		t.Fatalf("disconnected summary still contained quotes: %+v", row)
	}
}

func TestCatalogKeepsAssetIndexesAndRoutesNamespacedMarkets(t *testing.T) {
	native := perpMeta{Universe: []perpAsset{
		{Name: "OLD", Delisted: true},
		{Name: "BTC", Decimals: 5, MaxLeverage: 40},
	}}
	const symbol = "Abc:USD/Z"
	builder := perpMeta{Collateral: 1452, Universe: []perpAsset{
		{Name: "Abc:GONE", Delisted: true},
		{Name: symbol, Decimals: 2, MaxLeverage: 10, MarginMode: "noCross"},
	}}
	metadata, err := buildCatalog([]perpMeta{native, builder}, []*perpDex{nil, {Name: "Abc"}}, map[int]string{0: "USDC", 1452: "USDH"})
	if err != nil {
		t.Fatal(err)
	}
	market := metadata.markets[1]
	if len(metadata.markets) != 2 || metadata.markets[0].AssetID != 1 || market.AssetID != 110001 ||
		market.Dex != "Abc" || market.Quote != "USDH" || !market.OnlyIsolated || metadata.universe["Abc"][0] != "" {
		t.Fatalf("wrong market metadata: %+v", metadata)
	}
	h := NewHub()
	h.SetMarkets(metadata.markets)
	h.Connect()
	h.ApplyContexts(metadata.universe["Abc"], []Context{{Mark: "1"}, {Mark: "25", DayVolume: "530", Funding: "0.25"}})
	h.ApplyContexts(metadata.universe["Abc"], []Context{{}, {Mark: "26", Funding: "0.0"}})
	ctx := h.Summaries()[1].Context
	if ctx == nil || ctx.Mark != "26" || ctx.DayVolume != "530" || ctx.Funding != "0.0" {
		t.Fatalf("perpetual context patch lost existing data: %+v", ctx)
	}
	if _, ok := h.marketSymbol("ABC:USD/Z"); ok {
		t.Fatal("case sensitive perp-dex symbol matched with wrong casing")
	}

	load := func(_ context.Context, got, interval string) ([]Candle, error) {
		if got != symbol || interval != "5m" {
			return nil, fmt.Errorf("unexpected history request %q/%s", got, interval)
		}
		return []Candle{{OpenTime: 1, Close: "26"}}, nil
	}
	res := httptest.NewRecorder()
	(Server{Hub: h, Mode: "testnet", History: load}).Handler().ServeHTTP(res, httptest.NewRequest(http.MethodGet,
		"/v1/markets/"+url.PathEscape(symbol)+"/candles?interval=5m", nil))
	if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), `"c":"26"`) {
		t.Fatalf("unexpected namespaced history response: %d %s", res.Code, res.Body.String())
	}

	sub := h.subscribe(symbol)
	h.SetMarkets(metadata.markets[:1])
	if _, ok := h.marketSymbol(symbol); ok || h.clients != 0 {
		t.Fatal("removed market or its subscribers remained active")
	}
	select {
	case <-sub.done:
	default:
		t.Fatal("delisted market subscription was not closed")
	}
	h.unsubscribe(symbol, sub)
}

func TestCatalogCategoriesAndGzipSummaries(t *testing.T) {
	h := testHub()
	h.SetCategories(map[string]string{"BTC": "crypto"})
	h.Connect()
	h.Publish("context", "BTC", Context{Mark: "63000"})
	handler := (Server{Hub: h, Mode: "testnet"}).Handler()

	catalog := httptest.NewRecorder()
	handler.ServeHTTP(catalog, httptest.NewRequest(http.MethodGet, "/v1/markets", nil))
	var body struct {
		Markets []Market `json:"markets"`
	}
	if err := json.Unmarshal(catalog.Body.Bytes(), &body); err != nil || len(body.Markets) != 1 || body.Markets[0].Category != "crypto" {
		t.Fatalf("catalog lost category: %s", catalog.Body)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/market-summaries", nil)
	req.Header.Set("Accept-Encoding", "br, gzip")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Header().Get("Content-Encoding") != "gzip" || response.Header().Get("Vary") != "Accept-Encoding" {
		t.Fatalf("summary compression headers: %v", response.Header())
	}
	reader, err := gzip.NewReader(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var summaries []MarketSummary
	if err := json.NewDecoder(reader).Decode(&summaries); err != nil || len(summaries) != 1 || summaries[0].Context.Mark != "63000" {
		t.Fatalf("compressed market summaries: %+v, %v", summaries, err)
	}

	req.Header.Set("Accept-Encoding", "gzip;q=0, *;q=1")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	if response.Header().Get("Content-Encoding") != "" || !strings.Contains(response.Body.String(), "63000") {
		t.Fatalf("client rejection of gzip was ignored: %v", response.Header())
	}
}
