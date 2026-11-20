package main

import (
	"context"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"vector-perps/backend/internal/feed"
	"vector-perps/backend/internal/funding"
)

func main() {
	mode := os.Getenv("DEX_MODE")
	if mode == "" {
		mode = "mainnet"
	}
	if mode != "mainnet" && mode != "testnet" && mode != "demo" {
		log.Fatal("DEX_MODE must be mainnet, testnet or demo")
	}
	serviceFee, err := serviceFeeConfig(mode, os.Getenv("SPROUT_BUILDER_ADDRESS"), os.Getenv("SPROUT_BUILDER_FEE_TENTH_BPS"))
	if err != nil {
		log.Fatal(err)
	}
	funds, err := funding.NewQuoteService(mode)
	if err != nil {
		log.Fatal(err)
	}
	published, err := feed.NewPublishedConfig(os.Getenv("SPROUT_OPS_URL"), os.Getenv("SPROUT_OPS_INTERNAL_TOKEN"), mode)
	if err != nil {
		log.Fatal(err)
	}
	addr := os.Getenv("DEX_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	hub := feed.NewHub()
	api := feed.Server{Hub: hub, Mode: mode, ServiceFee: serviceFee, Funding: funds, Published: published}
	switch mode {
	case "demo":
		go feed.RunDemo(ctx, hub)
	case "mainnet", "testnet":
		source := feed.NewHyperliquid(hub, mode == "testnet")
		api.History = source.CandleSnapshot
		api.FundingRates = source.FundingHistory
		api.BookSnapshot = source.BookSnapshot
		go source.Run(ctx)
	}
	go func() {
		expiry := time.NewTicker(500 * time.Millisecond)
		defer expiry.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-expiry.C:
				hub.Expire(now)
			}
		}
	}()
	server := &http.Server{Addr: addr, Handler: api.Handler(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, stop := context.WithTimeout(context.Background(), 4*time.Second)
		defer stop()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("Vector gateway mode=%s addr=%s", mode, addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func serviceFeeConfig(mode, address, rate string) (*feed.ServiceFee, error) {
	if mode == "demo" || (address == "" && rate == "") {
		return nil, nil
	}
	address = strings.ToLower(address)
	if len(address) != 42 || !strings.HasPrefix(address, "0x") || address == "0x"+strings.Repeat("0", 40) {
		return nil, errors.New("SPROUT_BUILDER_ADDRESS must be a nonzero EVM address")
	}
	if _, err := hex.DecodeString(address[2:]); err != nil {
		return nil, errors.New("SPROUT_BUILDER_ADDRESS must be a nonzero EVM address")
	}
	if rate == "" && os.Getenv("SPROUT_OPS_URL") != "" {
		return &feed.ServiceFee{Recipient: address}, nil
	}
	units, err := strconv.Atoi(rate)
	if err != nil || units < 1 || units > 100 {
		return nil, errors.New("SPROUT_BUILDER_FEE_TENTH_BPS must be an integer between 1 and 100")
	}
	return &feed.ServiceFee{Recipient: address, RateTenthsBps: units}, nil
}
