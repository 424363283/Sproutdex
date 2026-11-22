package funding

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	arbitrumDomain = 3
	hyperEVMDomain = 19
	microUSDC      = 1_000_000
)

// Addresses are pinned to the native USDC and self-submitted CCTP route in the
// Circle address tables. Operational configuration cannot change a recipient.
type network struct {
	chainID, coreChainID int
	token, coreToken     string
	extension, forwarder string
	depositWallet        string
	messageTransmitter   string
	coreAPI, irisAPI     string
	arbitrumRPC, coreRPC string
}

func findNetwork(mode string) (network, bool) {
	switch mode {
	case "mainnet":
		return network{
			chainID: 42161, coreChainID: 999,
			token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", coreToken: "0xb88339cb7199b77e23db6e890353e22632ba630f",
			extension: "0xa95d9c1f655341597c94393fddc30cf3c08e4fce", forwarder: "0xb21d281dedb17ae5b501f6aa8256fe38c4e45757",
			depositWallet:      "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24",
			messageTransmitter: "0x81d40f21f12a8f0e3252bccb954d722d4c464b64",
			coreAPI:            "https://api.hyperliquid.xyz/info", irisAPI: "https://iris-api.circle.com",
			arbitrumRPC: os.Getenv("SPROUT_ARBITRUM_RPC_URL"), coreRPC: os.Getenv("SPROUT_HYPEREVM_RPC_URL"),
		}, true
	case "testnet":
		return network{
			chainID: 421614, coreChainID: 998,
			token: "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d", coreToken: "0x2b3370ee501b4a559b57d449569354196457d8ab",
			extension: "0x8e4e3d0e95c1bec4f3ec7f69aa48473e0ab6eb8d", forwarder: "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
			depositWallet:      "0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206",
			messageTransmitter: "0xe737e5cebeeba77efe34d4aa090756590b1ce275",
			coreAPI:            "https://api.hyperliquid-testnet.xyz/info", irisAPI: "https://iris-api-sandbox.circle.com",
			arbitrumRPC: os.Getenv("SPROUT_ARBITRUM_TESTNET_RPC_URL"), coreRPC: os.Getenv("SPROUT_HYPEREVM_TESTNET_RPC_URL"),
		}, true
	default:
		return network{}, false
	}
}

func hexString(value string, size int) bool {
	if len(value) != 2+size*2 || !strings.HasPrefix(value, "0x") {
		return false
	}
	_, err := hex.DecodeString(value[2:])
	return err == nil
}

func validOwner(value string) bool {
	return hexString(value, 20) && value != "0x"+strings.Repeat("0", 40)
}

func units(value string, scale int) (uint64, error) {
	if len(value) == 0 || len(value) > 25 {
		return 0, errors.New("invalid decimal")
	}
	whole, fraction, hasPoint := strings.Cut(value, ".")
	if whole == "" || (hasPoint && fraction == "") || len(fraction) > scale {
		return 0, errors.New("invalid decimal")
	}
	number := whole + fraction + strings.Repeat("0", scale-len(fraction))
	if strings.IndexFunc(number, func(c rune) bool { return c < '0' || c > '9' }) != -1 {
		return 0, errors.New("invalid decimal")
	}
	return strconv.ParseUint(number, 10, 64)
}

func usdc(value uint64, precision int) string {
	digits := strconv.FormatUint(value, 10)
	if len(digits) <= precision {
		digits = strings.Repeat("0", precision-len(digits)+1) + digits
	}
	point := len(digits) - precision
	return strings.TrimRight(strings.TrimRight(digits[:point]+"."+digits[point:], "0"), ".")
}

func addressWord(address string) string { return strings.Repeat("0", 24) + address[2:] }
func word(value uint64) string          { return fmt.Sprintf("%064x", value) }

func abiUint(data string, index int) (uint64, bool) {
	start := 2 + index*64
	if !strings.HasPrefix(data, "0x") || start+64 > len(data) {
		return 0, false
	}
	value, err := strconv.ParseUint(data[start:start+64], 16, 64)
	return value, err == nil
}

func abiAddress(data string, index int) string {
	start := 2 + index*64
	if !strings.HasPrefix(data, "0x") || start+64 > len(data) || data[start:start+24] != strings.Repeat("0", 24) {
		return ""
	}
	return "0x" + strings.ToLower(data[start+24:start+64])
}

type reader struct{ client *http.Client }

type upstreamHTTPError struct {
	status     int
	retryAfter time.Duration
}

func (e upstreamHTTPError) Error() string { return fmt.Sprintf("upstream replied %d", e.status) }

func retryAfter(value string) time.Duration {
	if seconds, err := strconv.ParseInt(value, 10, 32); err == nil {
		return time.Duration(seconds) * time.Second
	}
	if when, err := http.ParseTime(value); err == nil {
		return time.Until(when)
	}
	return 0
}

func newReader() reader {
	return reader{&http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}}
}

func (r reader) request(ctx context.Context, endpoint string, data, out any) error {
	method := http.MethodGet
	var body io.Reader
	if data != nil {
		payload, err := json.Marshal(data)
		if err != nil {
			return err
		}
		method = http.MethodPost
		body = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	if data != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := r.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return upstreamHTTPError{res.StatusCode, retryAfter(res.Header.Get("Retry-After"))}
	}
	return json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(out)
}

func (r reader) rpc(ctx context.Context, endpoint, method string, params []any, out any) error {
	if endpoint == "" {
		return errors.New("missing RPC endpoint")
	}
	var res struct {
		Result json.RawMessage
		Error  json.RawMessage
	}
	if err := r.request(ctx, endpoint, map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, &res); err != nil {
		return err
	}
	if len(res.Error) > 0 || len(res.Result) == 0 {
		return fmt.Errorf("%s unavailable", method)
	}
	return json.Unmarshal(res.Result, out)
}

func (r reader) checkChain(ctx context.Context, endpoint string, chainID int) error {
	var value string
	if err := r.rpc(ctx, endpoint, "eth_chainId", []any{}, &value); err != nil {
		return err
	}
	if value != fmt.Sprintf("0x%x", chainID) {
		return errors.New("RPC network mismatch")
	}
	return nil
}

func (r reader) call(ctx context.Context, endpoint, contract, data string) (string, error) {
	var value string
	err := r.rpc(ctx, endpoint, "eth_call", []any{map[string]string{"to": contract, "data": data}, "latest"}, &value)
	if err == nil && !hexString(value, 32) {
		err = errors.New("invalid contract response")
	}
	return value, err
}

func (r reader) info(ctx context.Context, net network, kind, address string, out any) error {
	return r.request(ctx, net.coreAPI, map[string]any{"type": kind, "user": address}, out)
}

func (r reader) withdrawalInfo(ctx context.Context, net network, kind, address string, out any) error {
	var err error
	var upstream upstreamHTTPError
	for _, backoff := range [...]time.Duration{0, 500 * time.Millisecond, 2 * time.Second} {
		if delay := max(backoff, upstream.retryAfter); delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
		err = r.info(ctx, net, kind, address, out)
		if !errors.As(err, &upstream) {
			return err
		}
		switch upstream.status {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		default:
			return err
		}
	}
	return err
}
