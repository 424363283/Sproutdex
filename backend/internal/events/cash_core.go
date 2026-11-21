package events

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type coreMovement struct {
	Hash  string
	Time  int64
	Delta struct {
		Type, User, Destination, Token, Amount, Fee, NativeTokenFee string
		SourceDex, DestinationDex                                   string
		Nonce                                                       int64
	}
}

type cashObservation struct {
	Balance         int64
	Movements       []coreMovement
	Through         int64
	SnapshotMatches bool
}

type cashSource interface {
	Observe(context.Context, int64) (cashObservation, error)
}

type cashCore struct {
	config CashConfig
	url    string
	http   *http.Client
}

func newCashCore(cfg CashConfig) *cashCore {
	url := "https://api.hyperliquid.xyz/info"
	if cfg.Network == "testnet" {
		url = "https://api.hyperliquid-testnet.xyz/info"
	}
	return &cashCore{config: cfg, url: url, http: &http.Client{
		Timeout: 6 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("unexpected HyperCore API redirect")
		},
	}}
}

func (c *cashCore) info(ctx context.Context, fields map[string]any, result any) error {
	body, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HyperCore info returned HTTP %d", res.StatusCode)
	}
	const maxBody = 4 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		return err
	}
	if len(data) > maxBody || bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return errors.New("invalid HyperCore response")
	}
	return json.Unmarshal(data, result)
}

var coreDecimal = regexp.MustCompile(`^[0-9]{1,12}(\.[0-9]{1,18})?$`)

func coreUnits(raw string) (int64, bool) {
	if !coreDecimal.MatchString(raw) {
		return 0, false
	}
	if strings.Contains(raw, ".") {
		raw = strings.TrimRight(strings.TrimRight(raw, "0"), ".")
	}
	whole, fraction, _ := strings.Cut(raw, ".")
	if len(fraction) > 6 {
		return 0, false
	}
	value, err := strconv.ParseInt(whole+fraction+strings.Repeat("0", 6-len(fraction)), 10, 64)
	return value, err == nil
}

func zeroFee(raw string) bool {
	fee, ok := coreUnits(raw)
	return raw == "" || (ok && fee == 0)
}

func (c *cashCore) tokenVerified(ctx context.Context) error {
	var metadata struct {
		Tokens []struct {
			Name, TokenID string
			Index         *int
		}
	}
	if err := c.info(ctx, map[string]any{"type": "spotMeta"}, &metadata); err != nil {
		return err
	}
	var count int
	for _, token := range metadata.Tokens {
		if token.Name != "USDC" {
			continue
		}
		if token.Index == nil || *token.Index != 0 || token.Name+":"+strings.ToLower(token.TokenID) != c.config.Token {
			return errors.New("HyperCore USDC token does not match the configured native token")
		}
		count++
	}
	if count != 1 {
		return errors.New("could not verify the HyperCore native USDC token")
	}
	return nil
}

func (c *cashCore) balance(ctx context.Context) (int64, bool, error) {
	var state struct {
		Balances *[]struct {
			Coin, Total, Hold string
			Token             *int
		}
	}
	if err := c.info(ctx, map[string]any{"type": "spotClearinghouseState", "user": c.config.Address}, &state); err != nil {
		return 0, false, err
	}
	if state.Balances == nil {
		return 0, false, errors.New("missing HyperCore spot balances")
	}
	var total int64
	var found, available bool
	available = true
	for _, item := range *state.Balances {
		if item.Coin != "USDC" && (item.Token == nil || *item.Token != 0) {
			continue
		}
		if found || item.Coin != "USDC" || item.Token == nil || *item.Token != 0 {
			return 0, false, errors.New("unexpected HyperCore USDC balance")
		}
		value, validTotal := coreUnits(item.Total)
		hold, validHold := coreUnits(item.Hold)
		if !validTotal || !validHold || hold > value {
			return 0, false, errors.New("HyperCore USDC balance cannot be represented exactly")
		}
		total, available, found = value, hold == 0, true
	}
	return total, available, nil
}

func (c *cashCore) movements(ctx context.Context, start, end int64) ([]coreMovement, error) {
	var rows []coreMovement
	err := c.info(ctx, map[string]any{"type": "userNonFundingLedgerUpdates", "user": c.config.Address,
		"startTime": start, "endTime": end}, &rows)
	if err != nil {
		return nil, err
	}
	if len(rows) < 500 {
		for _, row := range rows {
			if row.Time < start || row.Time > end {
				return nil, errors.New("unexpected HyperCore ledger timestamp")
			}
		}
		return rows, nil
	}
	if end <= start {
		return nil, errors.New("HyperCore ledger interval exceeds the response limit")
	}
	mid := start + (end-start)/2
	first, err := c.movements(ctx, start, mid)
	if err != nil {
		return nil, err
	}
	second, err := c.movements(ctx, mid+1, end)
	return append(first, second...), err
}

func (c *cashCore) Observe(ctx context.Context, start int64) (cashObservation, error) {
	if err := c.tokenVerified(ctx); err != nil {
		return cashObservation{}, err
	}
	before, available, err := c.balance(ctx)
	if err != nil {
		return cashObservation{}, err
	}
	end := time.Now().UnixMilli()
	rows, err := c.movements(ctx, start, end)
	if err != nil {
		return cashObservation{}, err
	}
	after, stillAvailable, err := c.balance(ctx)
	return cashObservation{Balance: after, Movements: rows, Through: end,
		SnapshotMatches: available && stillAvailable && before == after}, err
}
