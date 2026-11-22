package funding

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const testWallet = "0x1111111111111111111111111111111111111111"

func TestAmountAndFees(t *testing.T) {
	got, err := units("10.200001", 6)
	if err != nil || got != 10_200_001 || usdc(got, 6) != "10.200001" ||
		roundedProtocolFee(100*microUSDC, 500_000) != 5_000 {
		t.Fatalf("unexpected decimal or fee: %d, %v", got, err)
	}
	for _, input := range []string{"-1", "1.", "0.0000001", "1e2", "1 00", "1.2.3"} {
		if _, err := units(input, 6); err == nil {
			t.Errorf("accepted %q", input)
		}
	}
}

func TestQuotesAreDisabledByDefaultAndMainnetIsLimited(t *testing.T) {
	service := &QuoteService{mode: "mainnet", depositReady: true, pilot: map[string]struct{}{testWallet: {}}}
	for _, tc := range []struct {
		name, owner, amount, code string
		active                    bool
	}{
		{"unpublished", testWallet, "4", "funding_disabled", false},
		{"owner missing from release", "0x2222222222222222222222222222222222222222", "4", "not_in_pilot", true},
		{"over cap", testWallet, "100.000001", "pilot_limit", true},
		{"wrong precision", testWallet, "1.0000009", "invalid_amount", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rr := httptest.NewRecorder()
			r := httptest.NewRequest("POST", "/v1/funding/quote", strings.NewReader(`{"direction":"deposit","owner":"`+tc.owner+`","amount":"`+tc.amount+`"}`))
			service.ServeQuote(rr, r, func() bool { return tc.active })
			if !strings.Contains(rr.Body.String(), tc.code) || rr.Code < 400 {
				t.Fatalf("quote %d %s", rr.Code, rr.Body)
			}
		})
	}
}

func TestDepositOnlyDeploymentDoesNotRequireWithdrawalFees(t *testing.T) {
	t.Setenv("SPROUT_FUNDING_READY", "")
	t.Setenv("SPROUT_DEPOSIT_READY", "true")
	t.Setenv("SPROUT_ARBITRUM_RPC_URL", "https://arbitrum.example")
	t.Setenv("SPROUT_HYPEREVM_RPC_URL", "https://hyperevm.example")
	t.Setenv("SPROUT_CORE_WITHDRAW_PROTOCOL_FEE", "")
	t.Setenv("SPROUT_MAINNET_PILOT_WALLETS", testWallet)
	t.Setenv("SPROUT_MAINNET_PUBLIC_DEPOSITS", "")
	service, err := NewQuoteService("mainnet")
	if err != nil {
		t.Fatal(err)
	}
	if !service.DepositEnabled() || service.WithdrawEnabled() {
		t.Fatalf("unexpected availability: deposit=%v withdraw=%v", service.DepositEnabled(), service.WithdrawEnabled())
	}
	for _, direction := range []string{"deposit", "withdraw"} {
		request := httptest.NewRequest(http.MethodPost, "/v1/funding/quote",
			strings.NewReader(`{"direction":"`+direction+`","owner":"`+testWallet+`","amount":"10"}`))
		response := httptest.NewRecorder()
		service.ServeQuote(response, request, func() bool { return false })
		if response.Code != http.StatusForbidden || !strings.Contains(response.Body.String(), "funding_disabled") {
			t.Fatalf("%s quote bypassed its release gate: %d %s", direction, response.Code, response.Body)
		}
	}
	t.Setenv("SPROUT_MAINNET_PILOT_WALLETS", "")
	service, err = NewQuoteService("mainnet")
	if err != nil || service.DepositEnabled() {
		t.Fatalf("mainnet deposits require an explicit pilot wallet: %v, %v", service, err)
	}
}

func TestPublishedMainnetPublicDepositQuote(t *testing.T) {
	t.Setenv("SPROUT_FUNDING_READY", "")
	t.Setenv("SPROUT_DEPOSIT_READY", "true")
	t.Setenv("SPROUT_MAINNET_PUBLIC_DEPOSITS", "true")
	t.Setenv("SPROUT_MAINNET_PILOT_WALLETS", "")
	t.Setenv("SPROUT_ARBITRUM_RPC_URL", "https://arbitrum.example")
	t.Setenv("SPROUT_HYPEREVM_RPC_URL", "https://hyperevm.example")
	service, err := NewQuoteService("mainnet")
	if err != nil {
		t.Fatal(err)
	}
	service.client = &http.Client{Transport: testTransport(func(r *http.Request) *http.Response {
		if r.Method == http.MethodGet {
			return response([]map[string]any{{"finalityThreshold": 1000, "minimumFee": 0, "forwardFee": map[string]int{"high": 200000}}})
		}
		var rpc struct {
			Method string
			Params []json.RawMessage
		}
		if err := json.NewDecoder(r.Body).Decode(&rpc); err != nil {
			t.Fatal(err)
		}
		if rpc.Method == "eth_chainId" {
			if r.URL.Host == "arbitrum.example" {
				return response(map[string]string{"result": "0xa4b1"})
			}
			return response(map[string]string{"result": "0x3e7"})
		}
		var args map[string]string
		if err := json.Unmarshal(rpc.Params[0], &args); err != nil {
			t.Fatal(err)
		}
		value := word(0)
		switch {
		case args["to"] == service.net.extension:
			value = addressWord(service.net.token)
		case args["to"] == service.net.forwarder:
			value = addressWord(service.net.depositWallet)
		case strings.HasPrefix(args["data"], "0x0e721e6e"):
			value = word(1)
		}
		return response(map[string]string{"result": "0x" + value})
	})}
	makeQuote := func(published bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/funding/quote", strings.NewReader(`{"direction":"deposit","owner":"`+testWallet+`","amount":"125"}`))
		res := httptest.NewRecorder()
		service.ServeQuote(res, req, func() bool { return published })
		return res
	}
	if res := makeQuote(false); res.Code != http.StatusForbidden {
		t.Fatalf("unpublished quote: %d %s", res.Code, res.Body)
	}
	res := makeQuote(true)
	var got quote
	if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil || res.Code != http.StatusOK ||
		got.Owner != testWallet || got.ChainID != 42161 || got.NetAmount != "124.8" || got.MaxFee != "0.2" {
		t.Fatalf("public quote: %d %s", res.Code, res.Body)
	}
}

type testTransport func(*http.Request) *http.Response

func (f testTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r), nil }

func response(value any) *http.Response {
	data, _ := json.Marshal(value)
	return &http.Response{StatusCode: 200, Body: jsonBody{strings.NewReader(string(data))}}
}

type jsonBody struct{ *strings.Reader }

func (b jsonBody) Close() error { return nil }

func TestWithdrawalQuoteChecksNetworkAndSharedAvailabilityWithoutOps(t *testing.T) {
	net, _ := findNetwork("mainnet")
	net.coreRPC = "https://rpc.example"
	client := &http.Client{Transport: testTransport(func(req *http.Request) *http.Response {
		var body struct {
			Method, Type string
			Params       []json.RawMessage
		}
		_ = json.NewDecoder(req.Body).Decode(&body)
		switch body.Method {
		case "eth_chainId":
			return response(map[string]any{"result": "0x3e7"})
		case "eth_call":
			var call map[string]string
			_ = json.Unmarshal(body.Params[0], &call)
			value := uint64(0)
			if strings.HasPrefix(call["data"], "0xe26f7d23") {
				value = 200_000
			}
			return response(map[string]any{"result": "0x" + word(value)})
		}
		if body.Type == "userAbstraction" {
			return response("unifiedAccount")
		}
		return response(map[string]any{
			"balances":                         []any{map[string]any{"coin": "USDC", "token": 0, "total": "70", "hold": "4"}},
			"tokenToAvailableAfterMaintenance": [][]any{{0, "36.25000990"}},
		})
	})}
	service := &QuoteService{mode: "mainnet", net: net, withdrawReady: true, withdrawProtocolFee: 300_000, reader: reader{client}, inflight: make(chan struct{}, 1)}
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/v1/funding/quote", strings.NewReader(`{"direction":"withdraw","owner":"`+testWallet+`","amount":"11"}`))
	service.ServeQuote(rr, req, func() bool { t.Fatal("withdraw consulted ops configuration"); return false })
	var got quote
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil || rr.Code != 200 ||
		got.SourceDex == nil || *got.SourceDex != "spot" || got.AvailableAmount != "36.250009" || got.NetAmount != "10.5" {
		t.Fatalf("withdrawal quote %d %s", rr.Code, rr.Body)
	}
	rr = httptest.NewRecorder()
	service.ServeWithdrawalAvailability(rr, httptest.NewRequest("GET", "/v1/funding/withdrawable?owner="+testWallet, nil))
	var balances map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &balances); err != nil || rr.Code != 200 ||
		balances["availableAmount"] != got.AvailableAmount || balances["owner"] != testWallet {
		t.Fatalf("withdrawal availability %d %s", rr.Code, rr.Body)
	}
}

func TestWithdrawalAvailabilityRetriesTransientUpstreamFailure(t *testing.T) {
	net, _ := findNetwork("mainnet")
	attempts := 0
	client := &http.Client{Transport: testTransport(func(req *http.Request) *http.Response {
		var input struct{ Type string }
		if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		switch input.Type {
		case "userAbstraction":
			attempts++
			if attempts == 1 {
				reply := response(nil)
				reply.StatusCode = http.StatusTooManyRequests
				return reply
			}
			return response("unifiedAccount")
		case "spotClearinghouseState":
			return response(map[string]any{"balances": []any{}})
		default:
			t.Fatalf("unexpected request %q", input.Type)
			return nil
		}
	})}
	service := &QuoteService{mode: "mainnet", net: net, withdrawReady: true, reader: reader{client}, inflight: make(chan struct{}, 1)}
	recorder := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/v1/funding/withdrawable?owner="+testWallet, nil)
	service.ServeWithdrawalAvailability(recorder, req)
	if recorder.Code != http.StatusOK || attempts != 2 || !strings.Contains(recorder.Body.String(), `"availableAmount":"0"`) {
		t.Fatalf("expected recovered balance query: %d %s, %d attempts", recorder.Code, recorder.Body, attempts)
	}
}

func TestWithdrawalInfoDoesNotRetryBadRequests(t *testing.T) {
	net, _ := findNetwork("mainnet")
	attempts := 0
	upstream := reader{&http.Client{Transport: testTransport(func(*http.Request) *http.Response {
		attempts++
		reply := response(nil)
		reply.StatusCode = http.StatusBadRequest
		return reply
	})}}
	var value string
	err := upstream.withdrawalInfo(context.Background(), net, "userAbstraction", testWallet, &value)
	if err == nil || attempts != 1 {
		t.Fatalf("expected failure after one request, got %v after %d requests", err, attempts)
	}
}

func TestWithdrawalAvailabilityUsesOneSource(t *testing.T) {
	net, _ := findNetwork("mainnet")
	client := &http.Client{Transport: testTransport(func(req *http.Request) *http.Response {
		var input struct{ Type string }
		if err := json.NewDecoder(req.Body).Decode(&input); err != nil {
			t.Fatal(err)
		}
		switch input.Type {
		case "userAbstraction":
			return response("disabled")
		case "clearinghouseState":
			return response(map[string]string{"withdrawable": "17.00000009"})
		case "spotClearinghouseState":
			return response(map[string]any{"balances": []any{map[string]any{"coin": "USDC", "token": 0, "total": "21.0", "hold": "1.0"}}})
		default:
			t.Fatalf("unexpected request %q", input.Type)
			return nil
		}
	})}
	service := &QuoteService{mode: "mainnet", net: net, withdrawReady: true, reader: reader{client}, inflight: make(chan struct{}, 1)}
	recorder := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/v1/funding/withdrawable?owner="+testWallet, nil)
	service.ServeWithdrawalAvailability(recorder, req)
	var result map[string]string
	if err := json.Unmarshal(recorder.Body.Bytes(), &result); err != nil || recorder.Code != http.StatusOK ||
		result["availableAmount"] != "20" {
		t.Fatalf("expected a single source balance: %d %s", recorder.Code, recorder.Body)
	}
}

func TestUniqueCoreLedgerLinkRejectsCompetingDeposits(t *testing.T) {
	net, _ := findNetwork("mainnet")
	net.coreRPC = "https://core.example"
	target := &receipt{TransactionHash: "0x" + strings.Repeat("1", 64), BlockNumber: "0x100", timestamp: time.Now().Add(-time.Minute).Truncate(time.Second)}
	ledgerHash := "0x" + strings.Repeat("2", 64)
	amount := uint64(3_964_000_000)
	competing := false
	obs := &Observer{reader: reader{&http.Client{Transport: testTransport(func(req *http.Request) *http.Response {
		var body struct {
			Method string
			Params []json.RawMessage
		}
		_ = json.NewDecoder(req.Body).Decode(&body)
		switch body.Method {
		case "eth_getBlockByNumber":
			delta := int64(24)
			if string(body.Params[0]) == `"0xe8"` {
				delta = -24
			}
			return response(map[string]any{"result": block{Timestamp: fmt.Sprintf("0x%x", target.timestamp.Unix()+delta)}})
		case "eth_getLogs":
			entry := logEntry{Address: net.depositWallet, TransactionHash: target.TransactionHash,
				Topics: []string{sendAssetTopic, "0x" + addressWord(testWallet)}, Data: "0x" + word(amount) + word(0)}
			logs := []logEntry{entry}
			if competing {
				entry.TransactionHash = "0x" + strings.Repeat("3", 64)
				logs = append(logs, entry)
			}
			return response(map[string]any{"result": logs})
		default:
			return response([]any{map[string]any{"hash": ledgerHash, "time": target.timestamp.UnixMilli() + 400, "delta": map[string]string{
				"type": "send", "user": net.depositWallet, "destination": testWallet, "token": "USDC", "amount": "39.64", "sourceDex": "spot", "destinationDex": "",
			}}})
		}
	})}}}
	linked, method, err := obs.creditProof(context.Background(), net, testWallet, target, amount, target.timestamp)
	if err != nil || linked != ledgerHash || method != "unique_event" {
		t.Fatalf("canonical send not found: %s %s %v", linked, method, err)
	}
	competing = true
	linked, _, err = obs.creditProof(context.Background(), net, testWallet, target, amount, target.timestamp)
	if err != nil || linked != "" {
		t.Fatalf("ambiguous send labeled complete: %s %v", linked, err)
	}
}

func makeDepositMessage(net network, owner string, amount uint64) []byte {
	message := make([]byte, 432)
	binary.BigEndian.PutUint32(message[4:8], arbitrumDomain)
	binary.BigEndian.PutUint32(message[8:12], hyperEVMDomain)
	for slot, address := range map[int]string{
		108: net.forwarder, 152: net.token, 184: net.forwarder, 248: net.extension,
	} {
		value, _ := hex.DecodeString(addressWord(address))
		copy(message[slot:slot+32], value)
	}
	binary.BigEndian.PutUint64(message[240:248], amount)
	copy(message[376:400], "cctp-forward")
	binary.BigEndian.PutUint32(message[404:408], 24)
	receiver, _ := hex.DecodeString(owner[2:])
	copy(message[408:428], receiver)
	return message
}

func TestCCTPMessageCorrelation(t *testing.T) {
	net, _ := findNetwork("mainnet")
	msg := makeDepositMessage(net, testWallet, 10*microUSDC)
	if !depositMessageMatches(msg, net, testWallet, 10*microUSDC) {
		t.Fatal("valid deposit message rejected")
	}
	attested := append([]byte(nil), msg...)
	for _, offset := range []int{12, 144, 312, 344} {
		attested[offset] = 1
	}
	if !attestationMatches(msg, attested) {
		t.Fatal("normal attestation changes rejected")
	}
	attested[428] = 1
	if attestationMatches(msg, attested) || depositMessageMatches(attested, net, testWallet, 10*microUSDC) {
		t.Fatal("different CCTP route accepted")
	}
}

func TestLedgerNeverCreditsAnUnlinkedDeposit(t *testing.T) {
	net, _ := findNetwork("mainnet")
	evmHash := "0x" + strings.Repeat("1", 64)
	ledgerHash := "0x" + strings.Repeat("2", 64)
	linked := false
	observer := &Observer{reader: reader{&http.Client{Transport: testTransport(func(req *http.Request) *http.Response {
		delta := map[string]string{"type": "deposit", "usdc": "9.8"}
		if linked {
			delta["evmTxHash"] = evmHash
		}
		return response([]any{map[string]any{"hash": ledgerHash, "delta": delta}})
	})}}}
	now := time.Now()
	target := &receipt{TransactionHash: evmHash}
	result, _, err := observer.creditProof(context.Background(), net, testWallet, target, 980_000_000, now)
	if err != nil || result != "" {
		t.Fatalf("unlinked ledger matched: %s, %v", result, err)
	}
	linked = true
	result, _, err = observer.creditProof(context.Background(), net, testWallet, target, 980_000_000, now)
	if err != nil || result != ledgerHash {
		t.Fatalf("linked ledger not matched: %s, %v", result, err)
	}
}
