package funding

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	batchDepositTopic    = "0x062ad660dc3a81d13bf6723b58905d872e600e13af94e3f31109b14d57ab129b"
	messageSentTopic     = "0x8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036"
	messageReceivedTopic = "0xff48c13eda96b1cceacc6b9edeedc9e9db9d6226afbc30146b720c19d3addb1c"
	mintAndForwardTopic  = "0x7c77c294abdf00fb72b21272f440e7f664b15929dfe5e3689c33fb1456be0583"
	sendAssetTopic       = "0xf5e9b71b7a0ec5f112c549671463ab7b4f788764e329c97a9605296866a4a99d"
	crossWithdrawTopic   = "0x761918307e881a4e311536b54c38a673f25126bd4ad389ccbff15ef9b3a24c41"
	transferTopic        = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
)

type Job struct {
	Address, Mode, Direction, SourceTxHash, CoreNonce, Status string
	CreatedAt                                                 time.Time
	Evidence                                                  json.RawMessage
}

type Observation struct {
	Status, Amount, ReceivedAmount, DestinationTxHash string
	Evidence                                          json.RawMessage
}

type evidence struct {
	SourceHash           string `json:"sourceHash,omitempty"`
	SourceBlockHash      string `json:"sourceBlockHash,omitempty"`
	DestinationBlockHash string `json:"destinationBlockHash,omitempty"`
	ForwardTxHash        string `json:"forwardTxHash,omitempty"`
	MessageNonce         string `json:"messageNonce,omitempty"`
	CoreLedgerHash       string `json:"coreLedgerHash,omitempty"`
	CoreLedgerLink       string `json:"coreLedgerLink,omitempty"`
	SourceLogIndex       string `json:"sourceLogIndex,omitempty"`
	NextBlock            uint64 `json:"nextBlock,omitempty"`
	Reason               string `json:"reason,omitempty"`
}

type logEntry struct {
	Address, Data, LogIndex, TransactionHash string
	Topics                                   []string
	Removed                                  bool
}

func (l logEntry) event(contract, topic string, topicCount int) bool {
	return !l.Removed && strings.EqualFold(l.Address, contract) &&
		len(l.Topics) == topicCount && strings.EqualFold(l.Topics[0], topic)
}

type receipt struct {
	TransactionHash, BlockHash, BlockNumber, Status, From, To string
	Logs                                                      []logEntry
	timestamp                                                 time.Time
}

type block struct{ Hash, Timestamp, Number string }

type Observer struct {
	reader
	networks func(string) (network, bool)
}

func NewObserver() *Observer {
	return &Observer{reader: newReader(), networks: findNetwork}
}

func (s *Observer) Observe(ctx context.Context, job Job) (Observation, error) {
	net, ok := s.networks(job.Mode)
	job.Address = strings.ToLower(job.Address)
	if !ok || !validOwner(job.Address) || (job.Direction != "deposit" && job.Direction != "withdraw") {
		return Observation{}, errors.New("invalid observation job")
	}
	if s.checkChain(ctx, net.arbitrumRPC, net.chainID) != nil || s.checkChain(ctx, net.coreRPC, net.coreChainID) != nil {
		return Observation{}, errors.New("funding observer RPC unavailable")
	}
	result := Observation{Status: "submitted"}
	var proof evidence
	var err error
	if job.Direction == "deposit" {
		err = s.observeDeposit(ctx, net, job, &result, &proof)
	} else {
		err = s.observeWithdraw(ctx, net, job, &result, &proof)
	}
	if err != nil {
		return Observation{}, err
	}
	if (result.Status == "submitted" || result.Status == "source_confirmed" || result.Status == "bridging") &&
		(time.Since(job.CreatedAt) > time.Hour || job.Status == "credited") {
		result.Status = "needs_review"
		if proof.Reason == "" {
			proof.Reason = "awaiting_linked_evidence"
		}
	}
	result.Evidence, _ = json.Marshal(proof)
	return result, nil
}

// Canonical receipts are rechecked even for previously completed jobs.
func (s *Observer) receipt(ctx context.Context, endpoint, hash string) (*receipt, error) {
	if !hexString(hash, 32) {
		return nil, errors.New("invalid transaction hash")
	}
	var result *receipt
	if err := s.rpc(ctx, endpoint, "eth_getTransactionReceipt", []any{hash}, &result); err != nil || result == nil {
		return nil, err
	}
	if !strings.EqualFold(result.TransactionHash, hash) || !hexString(result.BlockHash, 32) ||
		(result.Status != "0x1" && result.Status != "0x0") {
		return nil, errors.New("invalid transaction receipt")
	}
	var current *block
	if err := s.rpc(ctx, endpoint, "eth_getBlockByNumber", []any{result.BlockNumber, false}, &current); err != nil {
		return nil, err
	}
	if current == nil || !strings.EqualFold(current.Hash, result.BlockHash) {
		return nil, nil
	}
	if timestamp, err := hexQuantity(current.Timestamp); err == nil && timestamp <= math.MaxInt64 {
		result.timestamp = time.Unix(int64(timestamp), 0)
	}
	return result, nil
}

func (s *Observer) observeDeposit(ctx context.Context, net network, job Job, result *Observation, proof *evidence) error {
	source, err := s.receipt(ctx, net.arbitrumRPC, job.SourceTxHash)
	if err != nil || source == nil {
		return err
	}
	proof.SourceHash, proof.SourceBlockHash = source.TransactionHash, source.BlockHash
	if !strings.EqualFold(source.From, job.Address) || !strings.EqualFold(source.To, net.extension) {
		result.Status = "needs_review"
		proof.Reason = "unexpected_deposit_sender_or_contract"
		return nil
	}
	if source.Status == "0x0" {
		var finalized block
		if err := s.rpc(ctx, net.arbitrumRPC, "eth_getBlockByNumber", []any{"finalized", false}, &finalized); err != nil {
			return err
		}
		height, hErr := hexQuantity(source.BlockNumber)
		final, fErr := hexQuantity(finalized.Number)
		if hErr == nil && fErr == nil && height <= final {
			result.Status = "failed"
			proof.Reason = "source_transaction_reverted"
		}
		return nil
	}
	message := sentMessage(source, net.messageTransmitter)
	amount, logIndex := depositAmount(source, net, job.Address)
	if amount == 0 || !depositMessageMatches(message, net, job.Address, amount) {
		result.Status = "needs_review"
		proof.Reason = "deposit_event_mismatch"
		return nil
	}
	result.Amount = usdc(amount, 6)
	proof.SourceLogIndex = logIndex
	result.Status = "source_confirmed"
	forwardHash, nonce, err := s.forward(ctx, net, arbitrumDomain, source.TransactionHash, message)
	if err != nil || forwardHash == "" {
		return err
	}
	result.Status = "bridging"
	proof.ForwardTxHash, proof.MessageNonce = forwardHash, nonce
	target, err := s.receipt(ctx, net.coreRPC, forwardHash)
	if err != nil || target == nil {
		return err
	}
	proof.DestinationBlockHash = target.BlockHash
	if target.Status != "0x1" || !receivedMessage(target, net.messageTransmitter, nonce, arbitrumDomain) {
		proof.Reason = "forward_message_unconfirmed"
		return nil
	}
	coreAmount := depositForwarded(target, net, job.Address, amount)
	if coreAmount == 0 {
		result.Status = "needs_review"
		proof.Reason = "forward_recipient_or_amount_mismatch"
		return nil
	}
	linked, method, err := s.creditProof(ctx, net, job.Address, target, coreAmount, job.CreatedAt)
	if err != nil || linked == "" {
		// The receipt proves an attempted CoreWriter transfer. The ledger
		// proves whether execution succeeded. Never infer it from a balance.
		proof.Reason = "awaiting_linked_core_credit"
		return err
	}
	proof.CoreLedgerHash = linked
	proof.CoreLedgerLink = method
	result.Status = "credited"
	result.ReceivedAmount = usdc(coreAmount, 8)
	result.DestinationTxHash = target.TransactionHash
	return nil
}

func depositAmount(source *receipt, net network, owner string) (uint64, string) {
	var deposit, debit uint64
	var index string
	for _, l := range source.Logs {
		if l.event(net.extension, batchDepositTopic, 1) {
			n, nOK := abiUint(l.Data, 0)
			value, vOK := abiUint(l.Data, 1)
			domain, dOK := abiUint(l.Data, 4)
			if deposit != 0 || !nOK || n != 1 || !vOK || !dOK || domain != hyperEVMDomain ||
				abiAddress(l.Data, 2) != owner || abiAddress(l.Data, 3) != net.forwarder {
				return 0, ""
			}
			deposit, index = value, l.LogIndex
		}
		if l.event(net.token, transferTopic, 3) && abiAddress(l.Topics[1], 0) == owner &&
			abiAddress(l.Topics[2], 0) == net.extension {
			value, ok := abiUint(l.Data, 0)
			if !ok || debit != 0 {
				return 0, ""
			}
			debit = value
		}
	}
	if debit != deposit {
		return 0, ""
	}
	return deposit, index
}

func depositMessageMatches(message []byte, net network, owner string, amount uint64) bool {
	const hookStart = 148 + 228
	if len(message) != hookStart+56 || binary.BigEndian.Uint32(message[4:8]) != arbitrumDomain ||
		binary.BigEndian.Uint32(message[8:12]) != hyperEVMDomain {
		return false
	}
	hook := message[hookStart:]
	value, ok := packedUint(message[216:248])
	return ok && amount == value && packedAddress(message[108:140]) == net.forwarder &&
		packedAddress(message[152:184]) == net.token && packedAddress(message[184:216]) == net.forwarder &&
		packedAddress(message[248:280]) == net.extension && string(bytes.TrimRight(hook[:24], "\x00")) == "cctp-forward" &&
		binary.BigEndian.Uint32(hook[24:28]) == 0 && binary.BigEndian.Uint32(hook[28:32]) == 24 &&
		"0x"+hex.EncodeToString(hook[32:52]) == owner && binary.BigEndian.Uint32(hook[52:56]) == 0
}

func depositForwarded(target *receipt, net network, owner string, amount uint64) uint64 {
	var minted, sent uint64
	for _, l := range target.Logs {
		if l.event(net.forwarder, mintAndForwardTopic, 4) &&
			abiAddress(l.Topics[1], 0) == owner && abiAddress(l.Topics[2], 0) == net.depositWallet &&
			abiAddress(l.Topics[3], 0) == net.coreToken {
			dex, dOK := abiUint(l.Data, 0)
			value, ok := abiUint(l.Data, 1)
			if minted != 0 || !dOK || dex != 0 || !ok || value > amount {
				return 0
			}
			minted = value
		}
		if l.event(net.depositWallet, sendAssetTopic, 2) && abiAddress(l.Topics[1], 0) == owner {
			dex, dOK := abiUint(l.Data, 1)
			core, ok := abiUint(l.Data, 0)
			if sent != 0 || !dOK || dex != 0 || !ok {
				return 0
			}
			sent = core
		}
	}
	if minted == 0 || minted > math.MaxUint64/100 || sent > minted*100 {
		return 0
	}
	return sent
}

func (s *Observer) creditProof(ctx context.Context, net network, owner string, target *receipt, amount uint64, since time.Time) (string, string, error) {
	const searchWindow = 8 * time.Second
	if !target.timestamp.IsZero() {
		since = target.timestamp
	}
	var ledger []struct {
		Hash  string
		Time  int64
		Delta struct {
			Type, User, Destination, Token, Amount, USDC, SourceTxHash, EvmTxHash string
			SourceDex, DestinationDex                                             *string
		}
	}
	if err := s.request(ctx, net.coreAPI, map[string]any{
		"type": "userNonFundingLedgerUpdates", "user": owner, "startTime": since.Add(-time.Minute).UnixMilli(),
	}, &ledger); err != nil {
		return "", "", err
	}
	var recent string
	ambiguous := false
	for _, entry := range ledger {
		delta := entry.Delta
		if !hexString(entry.Hash, 32) {
			continue
		}
		evmHash := target.TransactionHash
		direct := strings.EqualFold(entry.Hash, evmHash) || strings.EqualFold(delta.SourceTxHash, evmHash) || strings.EqualFold(delta.EvmTxHash, evmHash)
		if direct && delta.Type == "deposit" {
			if value, err := units(delta.USDC, 8); err == nil && value == amount {
				return entry.Hash, "direct", nil
			}
		}
		if delta.Type != "send" || !strings.EqualFold(delta.User, net.depositWallet) || !strings.EqualFold(delta.Destination, owner) ||
			strings.SplitN(delta.Token, ":", 2)[0] != "USDC" || delta.SourceDex == nil || *delta.SourceDex != "spot" ||
			delta.DestinationDex == nil || *delta.DestinationDex != "" {
			continue
		}
		value, err := units(delta.Amount, 8)
		if err != nil || value != amount {
			continue
		}
		if direct {
			return entry.Hash, "direct", nil
		}
		if !target.timestamp.IsZero() && entry.Time >= target.timestamp.UnixMilli() &&
			entry.Time <= target.timestamp.Add(searchWindow).UnixMilli() {
			ambiguous = ambiguous || (recent != "" && recent != entry.Hash)
			recent = entry.Hash
		}
	}
	if recent == "" || ambiguous || time.Since(target.timestamp) < searchWindow {
		return "", "", nil
	}
	// CoreWriter ledger entries can have a protocol hash distinct from the
	// EVM hash. Accept a canonical event only if no other matching wallet
	// event on that route can explain the ledger entry.
	ok, err := s.uniqueCoreSend(ctx, net, target, owner, amount, searchWindow)
	if err != nil || !ok {
		return "", "", err
	}
	return recent, "unique_event", nil
}

func (s *Observer) uniqueCoreSend(ctx context.Context, net network, target *receipt, owner string, amount uint64, window time.Duration) (bool, error) {
	height, err := hexQuantity(target.BlockNumber)
	if err != nil || height < 24 {
		return false, err
	}
	start, end := height-24, height+24
	startTime, err := s.blockTime(ctx, net.coreRPC, start)
	if err != nil {
		return false, err
	}
	endTime, err := s.blockTime(ctx, net.coreRPC, end)
	if err != nil {
		return false, err
	}
	if startTime.IsZero() || endTime.IsZero() || startTime.After(target.timestamp.Add(-window)) ||
		endTime.Before(target.timestamp.Add(window)) {
		return false, nil
	}
	var logs []logEntry
	query := map[string]any{"fromBlock": fmt.Sprintf("0x%x", start), "toBlock": fmt.Sprintf("0x%x", end),
		"address": net.depositWallet, "topics": []string{sendAssetTopic, "0x" + addressWord(owner)}}
	if err := s.rpc(ctx, net.coreRPC, "eth_getLogs", []any{query}, &logs); err != nil {
		return false, err
	}
	matches := 0
	for _, l := range logs {
		if !l.event(net.depositWallet, sendAssetTopic, 2) || abiAddress(l.Topics[1], 0) != owner {
			continue
		}
		n, nOK := abiUint(l.Data, 0)
		dex, dexOK := abiUint(l.Data, 1)
		if nOK && dexOK && n == amount && dex == 0 {
			if !strings.EqualFold(l.TransactionHash, target.TransactionHash) {
				return false, nil
			}
			matches++
		}
	}
	return matches == 1, nil
}

func (s *Observer) blockTime(ctx context.Context, rpc string, number uint64) (time.Time, error) {
	var current *block
	if err := s.rpc(ctx, rpc, "eth_getBlockByNumber", []any{fmt.Sprintf("0x%x", number), false}, &current); err != nil || current == nil {
		return time.Time{}, err
	}
	stamp, err := hexQuantity(current.Timestamp)
	if err != nil || stamp > math.MaxInt64 {
		return time.Time{}, errors.New("invalid block timestamp")
	}
	return time.Unix(int64(stamp), 0), nil
}

func (s *Observer) observeWithdraw(ctx context.Context, net network, job Job, result *Observation, proof *evidence) error {
	nonce, err := strconv.ParseUint(job.CoreNonce, 10, 64)
	if err != nil || nonce == 0 || nonce > math.MaxInt64 {
		return errors.New("invalid withdrawal nonce")
	}
	var previous evidence
	_ = json.Unmarshal(job.Evidence, &previous)
	hash := previous.SourceHash
	var receipt *receipt
	if hexString(hash, 32) {
		receipt, err = s.receipt(ctx, net.coreRPC, hash)
		if err != nil {
			return err
		}
	}
	if receipt == nil {
		if hash != "" {
			previous.NextBlock = 0
		}
		var next uint64
		hash, next, err = s.findWithdrawal(ctx, net, job, nonce, previous.NextBlock)
		if err != nil {
			return err
		}
		proof.NextBlock = next
		if hash == "" {
			return nil
		}
		receipt, err = s.receipt(ctx, net.coreRPC, hash)
		if err != nil || receipt == nil {
			return err
		}
	}
	proof.SourceHash, proof.SourceBlockHash = hash, receipt.BlockHash
	amount := withdrawalAmount(receipt, net, job.Address, nonce)
	message := sentMessage(receipt, net.messageTransmitter)
	if amount == 0 || !withdrawMessageMatches(message, net, job.Address, amount) {
		result.Status = "needs_review"
		proof.Reason = "withdrawal_event_mismatch"
		return nil
	}
	result.Amount = usdc(amount, 6)
	result.Status = "source_confirmed"
	targetHash, eventNonce, err := s.forward(ctx, net, hyperEVMDomain, hash, message)
	if err != nil || targetHash == "" {
		return err
	}
	proof.ForwardTxHash, proof.MessageNonce = targetHash, eventNonce
	result.Status = "bridging"
	target, err := s.receipt(ctx, net.arbitrumRPC, targetHash)
	if err != nil || target == nil {
		return err
	}
	proof.DestinationBlockHash = target.BlockHash
	if target.Status != "0x1" || !receivedMessage(target, net.messageTransmitter, eventNonce, hyperEVMDomain) {
		proof.Reason = "destination_message_unconfirmed"
		return nil
	}
	var payout uint64
	for _, l := range target.Logs {
		if !l.event(net.token, transferTopic, 3) || abiAddress(l.Topics[1], 0) != "0x"+strings.Repeat("0", 40) ||
			abiAddress(l.Topics[2], 0) != job.Address {
			continue
		}
		value, ok := abiUint(l.Data, 0)
		if payout != 0 || !ok || value > amount {
			payout = 0
			break
		}
		payout = value
	}
	if payout == 0 {
		result.Status = "needs_review"
		proof.Reason = "destination_usdc_mint_unconfirmed"
		return nil
	}
	result.Status = "credited"
	result.ReceivedAmount = usdc(payout, 6)
	result.DestinationTxHash = target.TransactionHash
	return nil
}

func withdrawalAmount(source *receipt, net network, owner string, nonce uint64) uint64 {
	if source.Status != "0x1" {
		return 0
	}
	var result uint64
	for _, l := range source.Logs {
		if !l.event(net.depositWallet, crossWithdrawTopic, 4) || abiAddress(l.Topics[1], 0) != owner ||
			abiAddress(l.Topics[2], 0) != owner || l.Topics[3] != "0x"+word(nonce) {
			continue
		}
		value, ok := abiUint(l.Data, 0)
		domain, dOK := abiUint(l.Data, 1)
		if result != 0 || !ok || !dOK || domain != arbitrumDomain {
			return 0
		}
		result = value
	}
	return result
}

func withdrawMessageMatches(message []byte, net network, owner string, amount uint64) bool {
	if len(message) < 148+228 || binary.BigEndian.Uint32(message[4:8]) != hyperEVMDomain ||
		binary.BigEndian.Uint32(message[8:12]) != arbitrumDomain {
		return false
	}
	value, ok := packedUint(message[216:248])
	return ok && value == amount && packedAddress(message[152:184]) == net.coreToken &&
		packedAddress(message[184:216]) == owner && packedAddress(message[248:280]) == net.depositWallet
}

func packedAddress(word []byte) string {
	if len(word) != 32 || len(bytes.TrimLeft(word[:12], "\x00")) != 0 {
		return ""
	}
	return "0x" + hex.EncodeToString(word[12:])
}

func packedUint(word []byte) (uint64, bool) {
	if len(word) != 32 || len(bytes.TrimLeft(word[:24], "\x00")) != 0 {
		return 0, false
	}
	return binary.BigEndian.Uint64(word[24:]), true
}

func sentMessage(r *receipt, transmitter string) []byte {
	var message []byte
	for _, l := range r.Logs {
		if !l.event(transmitter, messageSentTopic, 1) {
			continue
		}
		if message != nil {
			return nil
		}
		offset, offsetOK := abiUint(l.Data, 0)
		length, lengthOK := abiUint(l.Data, 1)
		if !offsetOK || offset != 32 || !lengthOK || length > 4096 || uint64(len(l.Data)) < 130+length*2 {
			return nil
		}
		var err error
		message, err = hex.DecodeString(l.Data[130 : 130+length*2])
		if err != nil {
			return nil
		}
	}
	return message
}

func receivedMessage(r *receipt, address, nonce string, domain uint64) bool {
	for _, l := range r.Logs {
		if l.event(address, messageReceivedTopic, 4) && strings.EqualFold(l.Topics[2], nonce) {
			value, ok := abiUint(l.Data, 0)
			if ok && value == domain {
				return true
			}
		}
	}
	return false
}

func (s *Observer) forward(ctx context.Context, net network, domain int, source string, original []byte) (string, string, error) {
	var response struct {
		SourceTxHash string
		Messages     []struct {
			Message, EventNonce, ForwardTxHash, Status string
		}
	}
	endpoint := fmt.Sprintf("%s/v2/messages/%d?transactionHash=%s", net.irisAPI, domain, source)
	if err := s.request(ctx, endpoint, nil, &response); err != nil {
		return "", "", err
	}
	if response.SourceTxHash != "" && !strings.EqualFold(response.SourceTxHash, source) {
		return "", "", errors.New("CCTP source hash mismatch")
	}
	for _, cctp := range response.Messages {
		if cctp.Status != "complete" || !hexString(cctp.EventNonce, 32) || !hexString(cctp.ForwardTxHash, 32) {
			continue
		}
		msg, err := hex.DecodeString(strings.TrimPrefix(cctp.Message, "0x"))
		if err == nil && attestationMatches(original, msg) &&
			strings.EqualFold(cctp.EventNonce, "0x"+hex.EncodeToString(msg[12:44])) {
			return strings.ToLower(cctp.ForwardTxHash), strings.ToLower(cctp.EventNonce), nil
		}
	}
	return "", "", nil
}

func attestationMatches(source, attested []byte) bool {
	// Circle fills in only the nonce, actual finality, executed fee, and
	// expiration. All routing data and hook bytes must match the burn.
	return len(source) >= 376 && len(source) == len(attested) &&
		bytes.Equal(source[:12], attested[:12]) && bytes.Equal(source[44:144], attested[44:144]) &&
		bytes.Equal(source[148:312], attested[148:312]) && bytes.Equal(source[376:], attested[376:])
}

func hexQuantity(value string) (uint64, error) {
	if !strings.HasPrefix(value, "0x") {
		return 0, errors.New("missing RPC quantity")
	}
	return strconv.ParseUint(value[2:], 16, 64)
}

func (s *Observer) findWithdrawal(ctx context.Context, net network, job Job, nonce, next uint64) (string, uint64, error) {
	var current block
	if err := s.rpc(ctx, net.coreRPC, "eth_getBlockByNumber", []any{"latest", false}, &current); err != nil {
		return "", next, err
	}
	latest, err := hexQuantity(current.Number)
	if err != nil || latest == 0 {
		return "", next, errors.New("HyperEVM block unavailable")
	}
	if next == 0 {
		// The nonce is generated as the millisecond timestamp before signing.
		startTime := time.UnixMilli(int64(nonce)).Add(-2 * time.Minute)
		if startTime.After(time.Now()) || startTime.Before(time.Now().Add(-7*24*time.Hour)) {
			startTime = job.CreatedAt.Add(-5 * time.Minute)
		}
		next, err = s.firstBlock(ctx, net, latest, startTime.Unix())
		if err != nil {
			return "", 0, err
		}
	}
	for scanned := 0; scanned < 6 && next <= latest; scanned++ {
		end := min(next+49, latest)
		query := map[string]any{
			"fromBlock": fmt.Sprintf("0x%x", next), "toBlock": fmt.Sprintf("0x%x", end),
			"address": net.depositWallet, "topics": []string{crossWithdrawTopic, "0x" + addressWord(job.Address),
				"0x" + addressWord(job.Address), "0x" + word(nonce)},
		}
		var logs []logEntry
		if err := s.rpc(ctx, net.coreRPC, "eth_getLogs", []any{query}, &logs); err != nil {
			return "", next, err
		}
		for _, l := range logs {
			if l.event(net.depositWallet, crossWithdrawTopic, 4) && hexString(l.TransactionHash, 32) {
				return strings.ToLower(l.TransactionHash), next, nil
			}
		}
		next = end + 1
	}
	if next > latest && latest > 10 {
		// Overlap the recent head on the next poll so a reorg cannot hide an
		// event that was previously absent from an unfinalized block.
		next = latest - 10
	}
	return "", next, nil
}

func (s *Observer) firstBlock(ctx context.Context, net network, high uint64, timestamp int64) (uint64, error) {
	low := uint64(1)
	for low < high {
		mid := low + (high-low)/2
		var blk *block
		if err := s.rpc(ctx, net.coreRPC, "eth_getBlockByNumber", []any{fmt.Sprintf("0x%x", mid), false}, &blk); err != nil {
			return 0, err
		}
		if blk == nil {
			// Public HyperEVM RPCs do not serve the earliest blocks.
			low = mid + 1
			continue
		}
		at, err := hexQuantity(blk.Timestamp)
		if err != nil {
			return 0, err
		}
		if int64(at) < timestamp {
			low = mid + 1
		} else {
			high = mid
		}
	}
	return low, nil
}
