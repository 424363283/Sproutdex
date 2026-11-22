package funding

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/bits"
	"net/http"
	"os"
	"strings"
	"time"
)

const pilotAmount = 100 * microUSDC

type QuoteService struct {
	mode                string
	net                 network
	depositReady        bool
	withdrawReady       bool
	mainnetPublic       bool
	pilot               map[string]struct{}
	withdrawProtocolFee uint64
	activationReserve   uint64
	inflight            chan struct{}
	reader
}

func NewQuoteService(mode string) (*QuoteService, error) {
	net, valid := findNetwork(mode)
	service := &QuoteService{mode: mode, net: net, reader: newReader(), pilot: make(map[string]struct{}), inflight: make(chan struct{}, 16)}
	if !valid {
		return service, nil
	}
	service.withdrawReady = os.Getenv("SPROUT_FUNDING_READY") == "true"
	service.depositReady = service.withdrawReady || os.Getenv("SPROUT_DEPOSIT_READY") == "true"
	if !service.depositReady {
		return service, nil
	}
	if net.arbitrumRPC == "" || net.coreRPC == "" {
		return nil, errors.New("funding requires both RPC URLs for the configured network")
	}
	service.mainnetPublic = mode == "mainnet" && os.Getenv("SPROUT_MAINNET_PUBLIC_DEPOSITS") == "true"
	if service.withdrawReady {
		protocolFee, err := units(os.Getenv("SPROUT_CORE_WITHDRAW_PROTOCOL_FEE"), 6)
		if err != nil || protocolFee > 10*microUSDC {
			return nil, errors.New("configure a reviewed SPROUT_CORE_WITHDRAW_PROTOCOL_FEE between 0 and 10 USDC")
		}
		reserve := os.Getenv("SPROUT_CORE_ACTIVATION_RESERVE")
		if reserve == "" {
			reserve = "1"
		}
		activation, err := units(reserve, 6)
		if err != nil || activation > microUSDC {
			return nil, errors.New("SPROUT_CORE_ACTIVATION_RESERVE must be between 0 and 1 USDC")
		}
		service.withdrawProtocolFee = protocolFee
		service.activationReserve = activation
	}
	for _, address := range strings.Split(os.Getenv("SPROUT_MAINNET_PILOT_WALLETS"), ",") {
		address = strings.ToLower(strings.TrimSpace(address))
		if address == "" {
			continue
		}
		if !validOwner(address) {
			return nil, errors.New("invalid address in SPROUT_MAINNET_PILOT_WALLETS")
		}
		service.pilot[address] = struct{}{}
	}
	return service, nil
}

func (s *QuoteService) WithdrawEnabled() bool { return s.withdrawReady }

func (s *QuoteService) DepositEnabled() bool {
	return s.depositReady && (s.mode == "testnet" || s.mainnetPublic || len(s.pilot) > 0)
}

func (s *QuoteService) ServeWithdrawalAvailability(w http.ResponseWriter, r *http.Request) {
	if !s.WithdrawEnabled() {
		quoteError(w, http.StatusForbidden, "funding_disabled")
		return
	}
	owner := strings.ToLower(r.URL.Query().Get("owner"))
	if !validOwner(owner) {
		quoteError(w, http.StatusBadRequest, "invalid_owner")
		return
	}
	select {
	case s.inflight <- struct{}{}:
		defer func() { <-s.inflight }()
	default:
		quoteError(w, http.StatusServiceUnavailable, "funding_unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	balances, err := s.withdrawalBalances(ctx, owner, 0)
	if err != nil {
		quoteError(w, http.StatusServiceUnavailable, "funding_unavailable")
		return
	}
	writeQuote(w, http.StatusOK, map[string]string{
		"mode": s.mode, "owner": owner, "availableAmount": usdc(max(balances.perp, balances.spot), 6),
	})
}

type quoteRequest struct {
	Direction string `json:"direction"`
	Owner     string `json:"owner"`
	Amount    string `json:"amount"`
}

type fees struct {
	Forwarding string `json:"forwarding"`
	Protocol   string `json:"protocol"`
	Activation string `json:"activation"`
}

type quote struct {
	Mode                 string  `json:"mode"`
	Direction            string  `json:"direction"`
	Owner                string  `json:"owner"`
	ChainID              int     `json:"chainId"`
	Amount               string  `json:"amount"`
	NetAmount            string  `json:"netAmount"`
	Fee                  string  `json:"fee"`
	MaxFee               string  `json:"maxFee"`
	ExpiresAt            int64   `json:"expiresAt"`
	FeeBreakdown         fees    `json:"feeBreakdown"`
	SourceDex            *string `json:"sourceDex,omitempty"`
	AvailableAmount      string  `json:"availableAmount,omitempty"`
	MinFinalityThreshold int     `json:"minFinalityThreshold,omitempty"`
}

func (s *QuoteService) ServeQuote(w http.ResponseWriter, r *http.Request, depositEnabled func() bool) {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	var input quoteRequest
	if err := decoder.Decode(&input); err != nil || (input.Direction != "deposit" && input.Direction != "withdraw") {
		quoteError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		quoteError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	input.Owner = strings.ToLower(input.Owner)
	if !validOwner(input.Owner) {
		quoteError(w, http.StatusBadRequest, "invalid_owner")
		return
	}
	amount, err := units(input.Amount, 6)
	if err != nil || amount == 0 || amount > math.MaxUint64/100 {
		quoteError(w, http.StatusBadRequest, "invalid_amount")
		return
	}
	if (input.Direction == "deposit" && (!s.DepositEnabled() || !depositEnabled())) ||
		(input.Direction == "withdraw" && !s.WithdrawEnabled()) {
		quoteError(w, http.StatusForbidden, "funding_disabled")
		return
	}
	if input.Direction == "deposit" {
		if s.mode == "mainnet" && !s.mainnetPublic {
			if _, ok := s.pilot[input.Owner]; !ok {
				quoteError(w, http.StatusForbidden, "not_in_pilot")
				return
			}
			if amount > pilotAmount {
				quoteError(w, http.StatusBadRequest, "pilot_limit")
				return
			}
		} else if s.mode == "testnet" && amount > 1_000*microUSDC {
			quoteError(w, http.StatusBadRequest, "pilot_limit")
			return
		}
	}
	select {
	case s.inflight <- struct{}{}:
		defer func() { <-s.inflight }()
	default:
		quoteError(w, http.StatusServiceUnavailable, "funding_unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	result := quote{Mode: s.mode, Direction: input.Direction, Owner: input.Owner, ChainID: s.net.chainID, Amount: usdc(amount, 6)}
	var code string
	switch input.Direction {
	case "deposit":
		code = s.depositQuote(ctx, &result, amount)
	case "withdraw":
		code = s.withdrawQuote(ctx, &result, amount)
	}
	if code != "" {
		status := http.StatusBadRequest
		if code == "funding_unavailable" {
			status = http.StatusServiceUnavailable
		}
		quoteError(w, status, code)
		return
	}
	result.ExpiresAt = time.Now().Add(30 * time.Second).UnixMilli()
	writeQuote(w, http.StatusOK, result)
}

func quoteError(w http.ResponseWriter, status int, code string) {
	writeQuote(w, status, map[string]string{"error": code})
}

func writeQuote(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *QuoteService) coreValue(ctx context.Context, method string) (uint64, bool) {
	value, err := s.call(ctx, s.net.coreRPC, s.net.depositWallet, method)
	if err != nil {
		return 0, false
	}
	return abiUint(value, 0)
}

func (s *QuoteService) depositQuote(ctx context.Context, result *quote, amount uint64) string {
	if s.mode == "testnet" {
		mainnet, _ := findNetwork("mainnet")
		var role struct{ Role string }
		if s.info(ctx, mainnet, "userRole", result.Owner, &role) != nil {
			return "funding_unavailable"
		}
		if role.Role != "user" {
			return "testnet_ineligible"
		}
	}
	if s.checkChain(ctx, s.net.arbitrumRPC, s.net.chainID) != nil || s.checkChain(ctx, s.net.coreRPC, s.net.coreChainID) != nil {
		return "funding_unavailable"
	}
	token, err := s.call(ctx, s.net.arbitrumRPC, s.net.extension, "0xfc0c546a")
	if err != nil || abiAddress(token, 0) != s.net.token {
		return "funding_unavailable"
	}
	forward, err := s.call(ctx, s.net.coreRPC, s.net.forwarder, "0x910c085b"+addressWord(s.net.coreToken))
	if err != nil || abiAddress(forward, 0) != s.net.depositWallet {
		return "funding_unavailable"
	}
	paused, pausedOK := s.coreValue(ctx, "0x5c975abb")
	disabled, disabledOK := s.coreValue(ctx, "0xa7917af3")
	dex, dexOK := s.coreValue(ctx, "0x0e721e6e"+word(0))
	if !pausedOK || paused != 0 || !disabledOK || disabled != 0 || !dexOK || dex != 1 {
		return "funding_unavailable"
	}
	feeCore, ok := s.coreValue(ctx, "0x820b3e1e")
	if !ok {
		return "funding_unavailable"
	}
	var activation uint64
	if feeCore > 0 {
		var role struct{ Role string }
		if s.info(ctx, s.net, "userRole", result.Owner, &role) != nil || (role.Role != "missing" && role.Role != "user") {
			return "funding_unavailable"
		}
		if role.Role == "missing" {
			activation = feeCore / 100
			if feeCore%100 != 0 {
				activation++
			}
		}
	}
	protocol, forwarding, ok := s.circleFee(ctx, amount)
	if !ok {
		return "funding_unavailable"
	}
	if protocol >= amount || forwarding >= amount-protocol || activation >= amount-protocol-forwarding {
		return "fee_exceeds_amount"
	}
	result.FeeBreakdown = fees{usdc(forwarding, 6), usdc(protocol, 6), usdc(activation, 6)}
	result.MaxFee = usdc(protocol+forwarding, 6)
	result.Fee = usdc(protocol+forwarding+activation, 6)
	result.NetAmount = usdc(amount-protocol-forwarding-activation, 6)
	result.MinFinalityThreshold = 1000
	return ""
}

func (s *QuoteService) circleFee(ctx context.Context, amount uint64) (uint64, uint64, bool) {
	var entries []struct {
		FinalityThreshold int
		MinimumFee        *json.Number
		ForwardFee        map[string]json.Number
	}
	if s.request(ctx, s.net.irisAPI+"/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true", nil, &entries) != nil {
		return 0, 0, false
	}
	for _, entry := range entries {
		if entry.FinalityThreshold != 1000 || entry.MinimumFee == nil {
			continue
		}
		// Fee percentages are basis points, potentially fractional. The
		// forwarding fee is already denominated in integer micro-USDC.
		bps, err := units(entry.MinimumFee.String(), 6)
		forward, fErr := units(entry.ForwardFee["high"].String(), 0)
		if err != nil || fErr != nil || bps > 100*microUSDC || forward > 10*microUSDC {
			return 0, 0, false
		}
		return roundedProtocolFee(amount, bps), forward, true
	}
	return 0, 0, false
}

func roundedProtocolFee(amount, scaledBps uint64) uint64 {
	const denominator = 10_000 * microUSDC
	hi, lo := bits.Mul64(amount, scaledBps)
	fee, remainder := bits.Div64(hi, lo, denominator)
	if remainder != 0 {
		fee++
	}
	return fee
}

func (s *QuoteService) withdrawQuote(ctx context.Context, result *quote, amount uint64) string {
	if s.checkChain(ctx, s.net.coreRPC, s.net.coreChainID) != nil {
		return "funding_unavailable"
	}
	paused, ok := s.coreValue(ctx, "0x5c975abb")
	if !ok || paused != 0 {
		return "funding_unavailable"
	}
	maxFee, ok := s.coreValue(ctx, "0xe26f7d23"+word(1)+word(arbitrumDomain))
	baseFee, baseOK := s.coreValue(ctx, "0xeeb97d18")
	if !ok || !baseOK || baseFee > maxFee || maxFee > 10*microUSDC {
		return "funding_unavailable"
	}
	totalFee := maxFee + s.withdrawProtocolFee + s.activationReserve
	if amount <= totalFee {
		return "fee_exceeds_amount"
	}
	balances, err := s.withdrawalBalances(ctx, result.Owner, amount)
	if err != nil {
		return "funding_unavailable"
	}
	source, available := "spot", balances.spot
	if balances.perp >= amount {
		source, available = "", balances.perp
	}
	if amount > available {
		return "insufficient_available"
	}
	result.SourceDex = &source
	result.AvailableAmount = usdc(available, 6)
	result.FeeBreakdown = fees{usdc(maxFee-baseFee, 6), usdc(baseFee+s.withdrawProtocolFee, 6), usdc(s.activationReserve, 6)}
	result.MaxFee = usdc(maxFee, 6)
	result.Fee = usdc(totalFee, 6)
	result.NetAmount = usdc(amount-totalFee, 6)
	return ""
}

type withdrawalBalances struct{ perp, spot uint64 }

func (s *QuoteService) withdrawalBalances(ctx context.Context, owner string, requested uint64) (withdrawalBalances, error) {
	var balances withdrawalBalances
	var abstraction string
	if err := s.withdrawalInfo(ctx, s.net, "userAbstraction", owner, &abstraction); err != nil {
		return balances, err
	}
	shared := abstraction == "unifiedAccount" || abstraction == "portfolioMargin"
	if !shared {
		if abstraction != "disabled" && abstraction != "default" {
			return balances, errors.New("unsupported trading account mode")
		}
		var perp struct{ Withdrawable string }
		if err := s.withdrawalInfo(ctx, s.net, "clearinghouseState", owner, &perp); err != nil {
			return balances, err
		}
		amount, err := units(perp.Withdrawable, 8)
		if err != nil {
			return balances, err
		}
		balances.perp = amount / 100
		if requested > 0 && balances.perp >= requested {
			return balances, nil
		}
	}
	var spot struct {
		Balances []struct {
			Coin, Total, Hold string
			Token             int
		}
		TokenToAvailableAfterMaintenance [][]json.RawMessage
	}
	if err := s.withdrawalInfo(ctx, s.net, "spotClearinghouseState", owner, &spot); err != nil {
		return balances, err
	}
	for _, balance := range spot.Balances {
		if balance.Token == 0 && balance.Coin == "USDC" {
			total, tErr := units(balance.Total, 8)
			hold, hErr := units(balance.Hold, 8)
			if tErr != nil || hErr != nil {
				return balances, errors.New("invalid account balances")
			}
			if total > hold {
				balances.spot = (total - hold) / 100
			}
			break
		}
	}
	if !shared || balances.spot == 0 {
		return balances, nil
	}
	for _, pair := range spot.TokenToAvailableAfterMaintenance {
		if len(pair) != 2 || string(pair[0]) != "0" {
			continue
		}
		var raw string
		if err := json.Unmarshal(pair[1], &raw); err != nil {
			return balances, err
		}
		value, err := units(raw, 8)
		balances.spot = min(balances.spot, value/100)
		return balances, err
	}
	return balances, errors.New("available shared margin unavailable")
}
