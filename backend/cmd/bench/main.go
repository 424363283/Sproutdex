package main

import (
	"bytes"
	"flag"
	"fmt"
	"log"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"vector-perps/backend/internal/feed"
)

func main() {
	concurrency := flag.Int("clients", 1000, "downstream WebSocket clients")
	rate := flag.Int("rate", 10, "book snapshots per second")
	duration := flag.Duration("duration", time.Minute, "measurement duration")
	flag.Parse()
	if *concurrency < 1 || *concurrency > 4096 || *rate < 1 || *rate > 1000 || *duration <= 0 {
		log.Fatal("invalid -clients, -rate or -duration")
	}
	interval := time.Second / time.Duration(*rate)
	target := int(*duration / interval)
	if target < 1 {
		log.Fatal("duration must allow at least one snapshot")
	}

	hub := feed.NewHub()
	hub.SetMarkets([]feed.Market{{Symbol: "BTC", MaxLeverage: 40, Quote: "USDC"}})
	hub.Connect()
	service := httptest.NewServer(feed.Server{Hub: hub, Mode: "demo"}.Handler())
	defer service.Close()
	expected := target * *concurrency
	results := make(chan []time.Duration, *concurrency)
	connections := make([]*websocket.Conn, 0, *concurrency)
	var consumers sync.WaitGroup
	for range *concurrency {
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(service.URL, "http")+"/v1/ws?symbol=BTC", nil)
		if err != nil {
			log.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, _, err := conn.ReadMessage(); err != nil {
			log.Fatalf("read initial subscription: %v", err)
		}
		_ = conn.SetReadDeadline(time.Time{})
		connections = append(connections, conn)
		consumers.Add(1)
		go func() {
			defer consumers.Done()
			latencies := make([]time.Duration, 0, target)
			defer func() { results <- latencies }()
			for {
				_, frame, err := conn.ReadMessage()
				if err != nil {
					return
				}
				received := time.Now()
				if stamp, ok := bookTimestamp(frame); ok {
					latencies = append(latencies, received.Sub(time.UnixMilli(stamp)))
				}
			}
		}()
	}

	var book feed.Book
	book.Coin = "BTC"
	for i := range feed.BookDepth {
		book.Levels[0] = append(book.Levels[0], feed.Level{Price: fmt.Sprintf("%d", 97500-i), Size: "0.125", Count: 5})
		book.Levels[1] = append(book.Levels[1], feed.Level{Price: fmt.Sprintf("%d", 97501+i), Size: "0.25", Count: 10})
	}
	ticker := time.NewTicker(interval)
	for range target {
		<-ticker.C
		book.Time = time.Now().UnixMilli()
		hub.Publish("book", "BTC", book)
	}
	ticker.Stop()
	time.Sleep(250 * time.Millisecond)
	for _, conn := range connections {
		_ = conn.Close()
	}
	consumers.Wait()
	close(results)
	latencies := make([]time.Duration, 0, expected)
	for samples := range results {
		latencies = append(latencies, samples...)
	}
	if len(latencies) == 0 {
		log.Fatal("no samples")
	}
	slices.Sort(latencies)
	percentile := func(percent int) time.Duration {
		return latencies[max(0, (len(latencies)*percent+99)/100-1)]
	}
	delivery := float64(len(latencies)) / float64(expected)
	fmt.Printf("clients=%d rate=%d/s samples=%d/%d delivery=%.2f%% p50=%s p95=%s p99=%s slow_clients=%d\n",
		*concurrency, *rate, len(latencies), expected, delivery*100, percentile(50), percentile(95), percentile(99), hub.SlowClients.Load())
	if delivery < .99 || percentile(95) >= 50*time.Millisecond {
		log.Fatal("benchmark threshold not met")
	}
}

// Inspect only the envelope. The sample measures delivery through the socket,
// independent of how a trading screen processes the order book.
func bookTimestamp(frame []byte) (int64, bool) {
	if !bytes.HasPrefix(frame, []byte(`{"type":"book",`)) {
		return 0, false
	}
	marker := []byte(`"ts":`)
	start := bytes.Index(frame, marker)
	if start < 0 {
		return 0, false
	}
	stamp := frame[start+len(marker):]
	end := bytes.IndexByte(stamp, ',')
	if end < 0 {
		return 0, false
	}
	value, err := strconv.ParseInt(string(stamp[:end]), 10, 64)
	return value, err == nil
}
