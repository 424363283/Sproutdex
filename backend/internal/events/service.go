package events

import (
	"context"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

//go:embed schema.sql
var schema string

//go:embed demo_seed.sql
var demoSeed string

const (
	micro        int64 = 1000000
	demoCredit         = 10000 * micro
	maxAmount          = 1000000 * micro
	evidenceWait       = 30 * time.Second
	Source             = "Hyperliquid mainnet oracle"
)

var (
	amountPattern  = regexp.MustCompile(`^[0-9]{1,7}(\.[0-9]{1,6})?$`)
	pricePattern   = regexp.MustCompile(`^[0-9]{1,16}(\.[0-9]{1,18})?$`)
	requestPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,80}$`)
)

type Problem struct {
	Status int
	Code   string
}

func (p *Problem) Error() string { return p.Code }

func conflict(code string) error { return &Problem{http.StatusConflict, code} }
func invalid(code string) error  { return &Problem{http.StatusBadRequest, code} }

type Service struct {
	db   *sql.DB
	cash bool
}

func New(db *sql.DB) *Service { return &Service{db: db} }

func Migrate(ctx context.Context, tx *sql.Tx) error {
	var cash bool
	if err := tx.QueryRowContext(ctx, "SELECT to_regclass('event_custody') IS NOT NULL").Scan(&cash); err != nil {
		return err
	}
	if cash {
		return errors.New("simulation migration cannot run in the event custody schema")
	}
	if err := migrateEngine(ctx, tx); err != nil {
		return err
	}
	if err := migratePayoutRules(ctx, tx, true); err != nil {
		return err
	}
	if err := migratePartners(ctx, tx, false); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, demoSeed)
	return err
}

func migrateEngine(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS event_assets (symbol text PRIMARY KEY)`); err != nil {
		return err
	}
	for _, asset := range eventAssets {
		if _, err := tx.ExecContext(ctx, `INSERT INTO event_assets(symbol) VALUES ($1) ON CONFLICT DO NOTHING`, asset.Symbol); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, schema)
	return err
}

func (s *Service) WalletID(ctx context.Context, address string, sessionUserID int64) (int64, error) {
	var ownerID int64
	err := s.db.QueryRowContext(ctx, "SELECT user_id FROM event_wallets WHERE address=$1", address).Scan(&ownerID)
	if !errors.Is(err, sql.ErrNoRows) {
		return ownerID, err
	}
	// Existing event orders and balances belong to the wallet's testnet ID.
	// Keep the chosen owner when another network verifies the address later.
	err = s.db.QueryRowContext(ctx, `INSERT INTO event_wallets (address, user_id)
		VALUES ($1, coalesce((SELECT id FROM wallet_users WHERE mode='testnet' AND address=$1), $2))
		ON CONFLICT (address) DO UPDATE SET address=EXCLUDED.address
		RETURNING user_id`, address, sessionUserID).Scan(&ownerID)
	return ownerID, err
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func units(text string) (int64, bool) {
	if !amountPattern.MatchString(text) {
		return 0, false
	}
	whole, fraction, _ := strings.Cut(text, ".")
	a, _ := strconv.ParseInt(whole, 10, 64)
	b, _ := strconv.ParseInt(fraction+strings.Repeat("0", 6-len(fraction)), 10, 64)
	value := a*micro + b
	return value, value > 0 && value <= maxAmount
}

func amount(value int64) string {
	whole := strconv.FormatInt(value/micro, 10)
	if value%micro == 0 {
		return whole
	}
	return whole + "." + strings.TrimRight(fmt.Sprintf("%06d", value%micro), "0")
}

func profit(stake int64, bps int) int64 { return stake * int64(bps) / 10000 }

type Market struct {
	Symbol        string `json:"symbol"`
	Seconds       int    `json:"seconds"`
	MaxOpen       int    `json:"maxOpen,omitempty"`
	ProfitBps     int    `json:"profitBps"`
	UpProfitBps   int    `json:"upProfitBps,omitempty"`
	DownProfitBps int    `json:"downProfitBps,omitempty"`
	MinAmount     string `json:"minAmount"`
	MaxAmount     string `json:"maxAmount"`
	Enabled       bool   `json:"enabled"`
}

func (m Market) rateFor(direction string) int {
	switch {
	case direction == "up" && m.UpProfitBps > 0:
		return m.UpProfitBps
	case direction == "down" && m.DownProfitBps > 0:
		return m.DownProfitBps
	default:
		return m.ProfitBps
	}
}

type Rules struct {
	Enabled         bool            `json:"enabled"`
	MaxOpen         int             `json:"maxOpen,omitempty"`
	MaxOpenBySymbol map[string]int  `json:"maxOpenBySymbol,omitempty"`
	EnabledBySymbol map[string]bool `json:"enabledBySymbol"`
	Markets         []Market        `json:"markets"`
}

func (r Rules) symbolEnabled(symbol string) bool {
	return r.EnabledBySymbol == nil || r.EnabledBySymbol[symbol]
}

type Policy struct {
	Revision int64 `json:"revision"`
	Rules
}

func (r Rules) valid() bool {
	legacy := len(r.MaxOpenBySymbol) == 0
	if legacy && (!openLimitValid(r.MaxOpen) || r.EnabledBySymbol != nil) {
		return false
	}
	if !legacy && r.MaxOpen != 0 {
		return false
	}
	seen := make(map[string]bool, len(r.Markets))
	symbols := make(map[string]bool, len(eventAssets))
	for _, market := range r.Markets {
		if !slices.Contains(eventDurations, market.Seconds) {
			return false
		}
		maxRate := maxProfitBps(market.Seconds)
		minimum, minOK := units(market.MinAmount)
		maximum, maxOK := units(market.MaxAmount)
		key := market.Symbol + strconv.Itoa(market.Seconds)
		if !symbolValid(market.Symbol) || seen[key] || !minOK || !maxOK || minimum > maximum ||
			(!legacy && !openLimitValid(r.MaxOpenBySymbol[market.Symbol])) ||
			(legacy && market.MaxOpen != 0) || (!legacy && !openLimitValid(market.MaxOpen)) ||
			market.ProfitBps < 1 || market.ProfitBps > maxRate ||
			market.UpProfitBps < 0 || market.UpProfitBps > maxRate ||
			market.DownProfitBps < 0 || market.DownProfitBps > maxRate {
			return false
		}
		seen[key] = true
		symbols[market.Symbol] = true
	}
	if legacy {
		return len(symbols) == 2 && symbols["BTC"] && symbols["ETH"]
	}
	if len(symbols) != len(r.MaxOpenBySymbol) {
		return false
	}
	for symbol := range r.EnabledBySymbol {
		if !symbols[symbol] {
			return false
		}
	}
	return true
}

func openLimitValid(limit int) bool { return limit >= 1 && limit <= 100 }

func policy(ctx context.Context, db queryer) (Policy, error) {
	var result Policy
	var raw []byte
	err := db.QueryRowContext(ctx, `SELECT r.revision, r.settings FROM event_control c
		JOIN event_rules r ON r.revision=c.revision WHERE c.id=1`).Scan(&result.Revision, &raw)
	if err != nil {
		return result, err
	}
	return result, json.Unmarshal(raw, &result.Rules)
}

// All event balance mutations take this lock before locking orders or accounts.
// The collector only appends evidence and does not acquire this lock.
func (s *Service) update(ctx context.Context, change func(*sql.Tx, int64) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var revision int64
	if err := tx.QueryRowContext(ctx, "SELECT revision FROM event_control WHERE id=1 FOR UPDATE").Scan(&revision); err != nil {
		return err
	}
	if err := change(tx, revision); err != nil {
		return err
	}
	return tx.Commit()
}

type Audit func(context.Context, *sql.Tx, int64) error

func (s *Service) Publish(ctx context.Context, base int64, rules Rules, audit Audit) (Policy, error) {
	if base < 1 || !rules.valid() {
		return Policy{}, invalid("invalid_event_rules")
	}
	raw, err := json.Marshal(rules)
	if err != nil {
		return Policy{}, err
	}
	result := Policy{Revision: base + 1, Rules: rules}
	err = s.update(ctx, func(tx *sql.Tx, revision int64) error {
		if revision != base {
			return conflict("event_rules_changed")
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO event_rules(revision, settings) VALUES ($1,$2::jsonb)", result.Revision, string(raw)); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE event_control SET revision=$1 WHERE id=1", result.Revision); err != nil {
			return err
		}
		return audit(ctx, tx, result.Revision)
	})
	return result, err
}

type Quote struct {
	ID         string    `json:"id"`
	Price      string    `json:"price"`
	ObservedAt time.Time `json:"observedAt"`
}

type MarketState struct {
	Policy
	Assets     []Asset          `json:"assets"`
	Source     string           `json:"source"`
	ServerTime time.Time        `json:"serverTime"`
	Quotes     map[string]Quote `json:"quotes"`
}

const currentPrice = `SELECT p.id, p.price, p.observed_at, p.feed_id FROM event_prices p
	JOIN event_feeds f ON f.id=p.feed_id
	WHERE p.symbol=$1 AND p.observed_at>=statement_timestamp()-interval '5 seconds' AND f.ended_at IS NULL
	ORDER BY p.observed_at DESC, p.id DESC LIMIT 1`

func (s *Service) Markets(ctx context.Context) (MarketState, error) {
	current, err := policy(ctx, s.db)
	result := MarketState{Policy: current, Assets: eventAssets, Source: Source, Quotes: map[string]Quote{}}
	if err != nil {
		return result, err
	}
	if err := s.db.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&result.ServerTime); err != nil {
		return result, err
	}
	for _, asset := range eventAssets {
		symbol := asset.Symbol
		var quote Quote
		err := s.db.QueryRowContext(ctx, "SELECT id::text, price::text, observed_at FROM ("+currentPrice+") p", symbol).
			Scan(&quote.ID, &quote.Price, &quote.ObservedAt)
		if err == nil {
			result.Quotes[symbol] = quote
		} else if !errors.Is(err, sql.ErrNoRows) {
			return result, err
		}
	}
	return result, nil
}

type AdminState struct {
	MarketState
	Reserve  string                 `json:"reserve"`
	Reserved string                 `json:"reserved"`
	Open     int                    `json:"open"`
	Payouts  map[int]PayoutSchedule `json:"payouts"`
}

func (s *Service) Admin(ctx context.Context) (AdminState, error) {
	markets, err := s.Markets(ctx)
	result := AdminState{MarketState: markets, Payouts: payoutSchedule()}
	if err != nil {
		return result, err
	}
	var reserve, reserved int64
	err = s.db.QueryRowContext(ctx, `SELECT (SELECT balance FROM event_accounts WHERE account='reserve'),
		(SELECT balance FROM event_accounts WHERE account='reserved'),
		(SELECT count(*) FROM event_orders WHERE outcome IS NULL)`).Scan(&reserve, &reserved, &result.Open)
	result.Reserve, result.Reserved = amount(reserve), amount(reserved)
	return result, err
}

func userAccount(user int64, bucket string) string {
	return "user:" + strconv.FormatInt(user, 10) + ":" + bucket
}

type Account struct {
	Funding          string         `json:"funding"`
	Event            string         `json:"event"`
	Frozen           string         `json:"frozen"`
	Credited         bool           `json:"credited"`
	Open             int            `json:"open"`
	Pending          int            `json:"pending,omitempty"`
	PendingByMarket  map[string]int `json:"pendingByMarket,omitempty"`
	OrderPaused      bool           `json:"orderPaused,omitempty"`
	RiskMaxAmount    string         `json:"riskMaxAmount,omitempty"`
	RiskMaxOpen      int            `json:"riskMaxOpen,omitempty"`
	RiskExpiresAt    *time.Time     `json:"riskExpiresAt,omitempty"`
	SettlementCursor string         `json:"settlementCursor"`
}

func (s *Service) Account(ctx context.Context, user int64) (Account, error) {
	var result Account
	var funding, event, frozen int64
	var pending []byte
	err := s.db.QueryRowContext(ctx, `WITH waiting AS (
		SELECT (intent->>'symbol')||':'||(intent->>'seconds') AS market,count(*) AS total
		FROM event_order_requests WHERE user_id=$1 AND order_id IS NULL AND error_code IS NULL
			AND deadline_at>statement_timestamp() GROUP BY market
	) SELECT coalesce((SELECT balance FROM event_accounts WHERE account=$2),0),
		coalesce((SELECT balance FROM event_accounts WHERE account=$3),0),
		coalesce((SELECT balance FROM event_accounts WHERE account=$4),0),
		EXISTS(SELECT 1 FROM event_journals WHERE user_id=$1 AND kind='credit'),
		(SELECT count(*) FROM event_orders WHERE user_id=$1 AND outcome IS NULL),
		coalesce((SELECT sum(total) FROM waiting),0),coalesce((SELECT jsonb_object_agg(market,total) FROM waiting),'{}'),
		coalesce((SELECT j.id::text FROM event_journals j WHERE j.user_id=$1 AND j.kind='settlement' ORDER BY j.id DESC LIMIT 1),'0')`,
		user, userAccount(user, "funding"), userAccount(user, "event"), userAccount(user, "frozen")).
		Scan(&funding, &event, &frozen, &result.Credited, &result.Open, &result.Pending, &pending, &result.SettlementCursor)
	result.Funding, result.Event, result.Frozen = amount(funding), amount(event), amount(frozen)
	if err != nil {
		return result, err
	}
	if result.Pending > 0 {
		if err := json.Unmarshal(pending, &result.PendingByMarket); err != nil {
			return result, err
		}
	}
	risk, err := walletRisk(ctx, s.db, user)
	result.OrderPaused, result.RiskMaxOpen = risk.paused, risk.maxOpen
	if risk.maxStake > 0 {
		result.RiskMaxAmount = amount(risk.maxStake)
	}
	if risk.expires.Valid {
		result.RiskExpiresAt = &risk.expires.Time
	}
	return result, err
}

type Receipt struct {
	JournalID string `json:"journalId"`
	OrderID   string `json:"orderId,omitempty"`
}

func (s *Service) userChange(ctx context.Context, user int64, key, kind, payload string,
	change func(*sql.Tx, int64) (int64, error)) (Receipt, error) {
	if !requestPattern.MatchString(key) {
		return Receipt{}, invalid("invalid_event_request_key")
	}
	fingerprint := fmt.Sprintf("%x", sha256.Sum256([]byte(kind+"\n"+payload)))
	var result Receipt
	err := s.update(ctx, func(tx *sql.Tx, revision int64) error {
		var saved string
		err := tx.QueryRowContext(ctx, `SELECT id::text, coalesce(order_id::text,''), fingerprint FROM event_journals
			WHERE user_id=$1 AND request_key=$2`, user, key).Scan(&result.JournalID, &result.OrderID, &saved)
		if err == nil {
			if saved != fingerprint {
				return conflict("event_request_conflict")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var orderRequestExists bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM event_order_requests WHERE user_id=$1 AND request_key=$2)`, user, key).Scan(&orderRequestExists); err != nil {
			return err
		}
		if orderRequestExists {
			return conflict("event_request_conflict")
		}
		for _, bucket := range []string{"funding", "event", "frozen"} {
			if _, err := tx.ExecContext(ctx, "INSERT INTO event_accounts(account) VALUES ($1) ON CONFLICT DO NOTHING", userAccount(user, bucket)); err != nil {
				return err
			}
		}
		order, err := change(tx, revision)
		if err != nil {
			return err
		}
		if order != 0 {
			result.OrderID = strconv.FormatInt(order, 10)
		}
		return tx.QueryRowContext(ctx, `SELECT id::text FROM event_journals WHERE user_id=$1 AND request_key=$2
			AND fingerprint=$3`, user, key, fingerprint).Scan(&result.JournalID)
	})
	return result, err
}

func requestJournal(ctx context.Context, tx *sql.Tx, user int64, key, kind, payload string, order int64) (int64, error) {
	fingerprint := fmt.Sprintf("%x", sha256.Sum256([]byte(kind+"\n"+payload)))
	var journal int64
	err := tx.QueryRowContext(ctx, `INSERT INTO event_journals(user_id, kind, request_key, fingerprint, order_id)
		VALUES ($1,$2,$3,$4,nullif($5::bigint,0)) RETURNING id`, user, kind, key, fingerprint, order).Scan(&journal)
	return journal, err
}

func post(ctx context.Context, tx *sql.Tx, journal int64, debit, credit string, value int64, insufficient string) error {
	if value == 0 {
		return nil
	}
	var ignored int64
	err := tx.QueryRowContext(ctx, `UPDATE event_accounts SET balance=balance-$2
		WHERE account=$1 AND (balance>=$2 OR account IN ('issuance','chain_clearing')) RETURNING balance`, debit, value).Scan(&ignored)
	if errors.Is(err, sql.ErrNoRows) && insufficient != "" {
		return conflict(insufficient)
	}
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE event_accounts SET balance=balance+$2 WHERE account=$1", credit, value); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO event_postings(journal_id,debit,credit,amount) VALUES ($1,$2,$3,$4)", journal, debit, credit, value)
	return err
}

func (s *Service) Credit(ctx context.Context, user int64, key string) (Receipt, error) {
	if s.cash {
		return Receipt{}, conflict("demo_credit_unavailable")
	}
	return s.userChange(ctx, user, key, "credit", "", func(tx *sql.Tx, _ int64) (int64, error) {
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM event_journals WHERE user_id=$1 AND kind='credit')", user).Scan(&exists); err != nil {
			return 0, err
		}
		if exists {
			return 0, conflict("event_already_credited")
		}
		journal, err := requestJournal(ctx, tx, user, key, "credit", "", 0)
		if err != nil {
			return 0, err
		}
		return 0, post(ctx, tx, journal, "issuance", userAccount(user, "funding"), demoCredit, "")
	})
}

func (s *Service) Transfer(ctx context.Context, user int64, key, direction, input string) (Receipt, error) {
	value, ok := units(input)
	if !ok || (direction != "to_event" && direction != "to_funding") {
		return Receipt{}, invalid("invalid_event_transfer")
	}
	debit, credit := userAccount(user, "funding"), userAccount(user, "event")
	if direction == "to_funding" {
		debit, credit = credit, debit
	}
	payload := amount(value)
	return s.userChange(ctx, user, key, direction, payload, func(tx *sql.Tx, _ int64) (int64, error) {
		journal, err := requestJournal(ctx, tx, user, key, direction, payload, 0)
		if err != nil {
			return 0, err
		}
		return 0, post(ctx, tx, journal, debit, credit, value, "event_insufficient_balance")
	})
}
