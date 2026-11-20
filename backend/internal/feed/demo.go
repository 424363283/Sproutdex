package feed

import (
	"context"
	"fmt"
	"math"
	"strconv"
	"time"
)

func RunDemo(ctx context.Context, h *Hub) {
	h.SetMarkets([]Market{
		{Symbol: "BTC", AssetID: 0, SizeDecimals: 5, MaxLeverage: 40, Quote: "USDC"},
		{Symbol: "ETH", AssetID: 1, SizeDecimals: 4, MaxLeverage: 25, Quote: "USDC"},
		{Symbol: "SOL", AssetID: 2, SizeDecimals: 2, MaxLeverage: 20, Quote: "USDC"},
	})
	h.Connect()
	defer h.Disconnect()
	now := time.Now()
	prices := []float64{97642.5, 3381.45, 188.21}
	steps := []float64{1, 0.1, 0.01}
	bars := make([]map[string]Candle, len(demoSymbols))
	for i, symbol := range demoSymbols {
		bars[i] = make(map[string]Candle, len(CandleIntervals))
		for _, interval := range CandleIntervals {
			history := demoHistory(now, interval, prices[i])
			h.MergeCandles(symbol, interval, history)
			bars[i][interval] = history[len(history)-1]
		}
	}

	ticker := time.NewTicker(850 * time.Millisecond)
	defer ticker.Stop()
	var tick int64
	for {
		stamp := time.Now()
		for i, symbol := range demoSymbols {
			price := prices[i] * (1 + math.Sin(float64(tick+int64(i)*7)/16)*0.0004)
			step := steps[i]
			priceLevel := math.Round(price/step) * step
			var levels [2][]Level
			for j := range BookDepth {
				for side := range levels {
					qty := 0.15 + math.Abs(math.Sin(float64(j)*31+float64(side*24+i)+float64(tick)/4))*float64(i*3+2)
					px := priceLevel + math.Copysign(float64(j+1)*step*float64(4+i), float64(2*side-1))
					levels[side] = append(levels[side], Level{demoPrice(px), demoPrice(qty), j%8 + 1})
				}
			}
			h.Publish("book", symbol, Book{symbol, stamp.UnixMilli(), levels})
			h.Publish("context", symbol, Context{
				Mark: demoPrice(price), Oracle: demoPrice(price * 1.0002),
				Funding: "0.0000125", PreviousDay: demoPrice(prices[i] * 0.977),
				DayVolume:    fmt.Sprintf("%.2f", 140235661.50/float64(i+1)),
				OpenInterest: fmt.Sprintf("%.2f", 4892.0*float64(i+1)),
			})

			closePx := demoPrice(price)
			qty := 0.1 + math.Abs(math.Sin(float64(tick)+float64(i)))
			for _, interval := range CandleIntervals {
				window := candleDurations[interval]
				start := stamp.Truncate(window)
				bar := bars[i][interval]
				if bar.OpenTime != start.UnixMilli() {
					bar = Candle{Interval: interval, OpenTime: start.UnixMilli(),
						CloseTime: start.Add(window).UnixMilli() - 1,
						Open:      closePx, High: closePx, Low: closePx, Close: closePx, Volume: "0"}
				}
				high, _ := strconv.ParseFloat(bar.High, 64)
				low, _ := strconv.ParseFloat(bar.Low, 64)
				volume, _ := strconv.ParseFloat(bar.Volume, 64)
				bar.High = demoPrice(max(price, high))
				bar.Low = demoPrice(min(price, low))
				bar.Close = closePx
				bar.Volume = fmt.Sprintf("%.4f", volume+qty)
				bar.Trades++
				bars[i][interval] = bar
				h.Publish("candle", symbol, bar)
			}
			side := "B"
			if tick%3 == 0 {
				side = "A"
			}
			h.Publish("trades", symbol, []Trade{{symbol, side, closePx, demoPrice(qty), stamp.UnixMilli(), tick}})
		}
		tick++
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func demoPrice(price float64) string {
	return strconv.FormatFloat(price, 'f', 3, 64)
}

func demoHistory(now time.Time, interval string, price float64) []Candle {
	window := candleDurations[interval]
	start := now.Truncate(window)
	history := make([]Candle, 0, HistorySize)
	drift := math.Min(0.22, 0.016+math.Log2(1+window.Minutes())*0.017)
	previous := price * (1 - drift)
	for i := range HistorySize {
		barTime := start.Add(time.Duration(i-HistorySize) * window)
		progress := float64(i) / (HistorySize - 1)
		path := (1 - progress) * (math.Sin(progress*27)*0.018 + math.Sin(progress*110)*0.005)
		closePrice := price * (1 - drift*(1-progress) + path)
		wick := price * (0.0003 + 0.0008*math.Abs(math.Sin(float64(i)*2.15)))
		history = append(history, Candle{
			Interval: interval, OpenTime: barTime.UnixMilli(), CloseTime: barTime.Add(window).UnixMilli() - 1,
			Open: demoPrice(previous), High: demoPrice(max(previous, closePrice) + wick),
			Low: demoPrice(min(previous, closePrice) - wick), Close: demoPrice(closePrice),
			Volume: fmt.Sprintf("%.4f", (11+26*math.Pow(math.Abs(math.Cos(float64(i)*1.7)), 2)+69*math.Pow(math.Abs(math.Sin(float64(i)*0.83)), 14))*window.Minutes()),
			Trades: int64(30 * window.Minutes()),
		})
		previous = closePrice
	}
	return history
}
