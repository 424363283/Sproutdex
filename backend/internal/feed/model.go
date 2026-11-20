package feed

import "time"

var demoSymbols = []string{"BTC", "ETH", "SOL"}

var CandleIntervals = []string{"1m", "5m", "15m", "1h", "4h", "1d"}

var candleDurations = map[string]time.Duration{
	"1m": time.Minute, "5m": 5 * time.Minute, "15m": 15 * time.Minute,
	"1h": time.Hour, "4h": 4 * time.Hour, "1d": 24 * time.Hour,
}

const (
	HistorySize = 300
	BookDepth   = 20
	StaleAfter  = 5 * time.Second
)

type Market struct {
	Symbol       string `json:"symbol"`
	AssetID      int    `json:"assetId"`
	SizeDecimals int    `json:"szDecimals"`
	MaxLeverage  int    `json:"maxLeverage"`
	Dex          string `json:"dex,omitempty"`
	Quote        string `json:"quote"`
	OnlyIsolated bool   `json:"onlyIsolated,omitempty"`
	Category     string `json:"category,omitempty"`
}

type MarketSummary struct {
	Symbol  string   `json:"symbol"`
	Last    string   `json:"lastPx,omitempty"`
	Context *Context `json:"context,omitempty"`
}

type Level struct {
	Price string `json:"px"`
	Size  string `json:"sz"`
	Count int    `json:"n"`
}

type Book struct {
	Coin   string     `json:"coin"`
	Time   int64      `json:"time"`
	Levels [2][]Level `json:"levels"`
}

type Trade struct {
	Coin  string `json:"coin"`
	Side  string `json:"side"`
	Price string `json:"px"`
	Size  string `json:"sz"`
	Time  int64  `json:"time"`
	ID    int64  `json:"tid"`
}

type Candle struct {
	Interval  string `json:"i,omitempty"`
	OpenTime  int64  `json:"t"`
	CloseTime int64  `json:"T"`
	Open      string `json:"o"`
	High      string `json:"h"`
	Low       string `json:"l"`
	Close     string `json:"c"`
	Volume    string `json:"v"`
	Trades    int64  `json:"n"`
}

type Context struct {
	OpenInterest string `json:"openInterest"`
	Mark         string `json:"markPx"`
	Oracle       string `json:"oraclePx"`
	Funding      string `json:"funding"`
	PreviousDay  string `json:"prevDayPx"`
	DayVolume    string `json:"dayNtlVlm"`
}

type Status struct {
	Stale bool `json:"stale"`
}

type Frame struct {
	Type   string `json:"type"`
	Symbol string `json:"symbol"`
	Time   int64  `json:"ts"`
	Data   any    `json:"data"`
}
