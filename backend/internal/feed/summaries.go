package feed

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

func marketSummaries(h *Hub) http.HandlerFunc {
	var mu sync.Mutex
	var plain, compressed []byte
	var expires time.Time
	var epoch uint64
	return func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		generation := h.summaryEpoch.Load()
		if time.Now().After(expires) || generation != epoch {
			next, err := json.Marshal(h.Summaries())
			if err != nil {
				mu.Unlock()
				http.Error(w, "market summaries unavailable", http.StatusServiceUnavailable)
				return
			}
			epoch = generation
			expires = time.Now().Add(time.Second)
			plain, compressed = next, nil
		}
		content := plain
		isGzip := acceptsGzip(r.Header.Get("Accept-Encoding"))
		if isGzip {
			if compressed == nil {
				var out bytes.Buffer
				zip, _ := gzip.NewWriterLevel(&out, gzip.BestSpeed)
				_, _ = zip.Write(plain)
				_ = zip.Close()
				compressed = out.Bytes()
			}
			content = compressed
		}
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Add("Vary", "Accept-Encoding")
		if isGzip {
			w.Header().Set("Content-Encoding", "gzip")
		}
		_, _ = w.Write(content)
	}
}

func acceptsGzip(header string) bool {
	wildcard := false
	for _, entry := range strings.Split(header, ",") {
		coding, parameters, _ := strings.Cut(entry, ";")
		coding = strings.TrimSpace(strings.ToLower(coding))
		if coding != "gzip" && coding != "*" {
			continue
		}
		allowed := true
		for _, option := range strings.Split(parameters, ";") {
			name, value, _ := strings.Cut(option, "=")
			if strings.EqualFold(strings.TrimSpace(name), "q") {
				quality, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
				allowed = err == nil && quality > 0
			}
		}
		if coding == "gzip" {
			return allowed
		}
		wildcard = allowed
	}
	return wildcard
}
