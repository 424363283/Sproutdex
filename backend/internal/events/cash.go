package events

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed cash.sql
var cashSchema string

const custodyReadySQL = `c.healthy AND coalesce(c.checked_at>statement_timestamp()-interval '35 seconds',false)`

var (
	addressFormat = regexp.MustCompile(`^0x[0-9a-f]{40}$`)
	tokenFormat   = regexp.MustCompile(`^USDC:0x[0-9a-f]{32}$`)
	hashFormat    = regexp.MustCompile(`^0x[0-9a-f]{64}$`)
)

type CashConfig struct {
	Network, Address, Treasury, Token string
	MaxTransfer, MaxCustody           string
	PartnerTreasury                   string
}

type Cash struct {
	Engine *Service
	config CashConfig
	core   cashSource
}

func OpenCash(ctx context.Context, db *sql.DB, cfg CashConfig) (*Cash, error) {
	cfg.Address = strings.ToLower(cfg.Address)
	cfg.Treasury = strings.ToLower(cfg.Treasury)
	cfg.PartnerTreasury = strings.ToLower(cfg.PartnerTreasury)
	maxTransfer, transferOK := units(cfg.MaxTransfer)
	maxCustody, custodyOK := units(cfg.MaxCustody)
	if (cfg.Network != "mainnet" && cfg.Network != "testnet") ||
		!validCashAddress(cfg.Address) || !validCashAddress(cfg.Treasury) || cfg.Address == cfg.Treasury ||
		!tokenFormat.MatchString(cfg.Token) || !transferOK || !custodyOK || maxTransfer > maxCustody {
		return nil, errors.New("invalid real event custody configuration")
	}
	if cfg.PartnerTreasury != "" && (!validCashAddress(cfg.PartnerTreasury) ||
		cfg.PartnerTreasury == cfg.Address || cfg.PartnerTreasury == cfg.Treasury) {
		return nil, errors.New("invalid partner treasury wallet")
	}

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Use the same migration lock as ops so an accidentally shared schema
	// cannot initialize in both modes concurrently.
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(1919202868)"); err != nil {
		return nil, err
	}
	var hasCash, occupied bool
	err = tx.QueryRowContext(ctx, `SELECT to_regclass('event_custody') IS NOT NULL,
		to_regclass('event_control') IS NOT NULL OR to_regclass('wallet_users') IS NOT NULL`).Scan(&hasCash, &occupied)
	if err != nil {
		return nil, err
	}
	if !hasCash && occupied {
		return nil, errors.New("real events require a dedicated schema without an existing ops or simulation ledger")
	}
	if !hasCash {
		if _, err := tx.ExecContext(ctx, `CREATE TABLE wallet_users(id bigserial PRIMARY KEY, address text NOT NULL UNIQUE)`); err != nil {
			return nil, err
		}
		if err := migrateEngine(ctx, tx); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, cashSchema); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO event_custody(id,network,address,treasury,token,max_transfer,max_custody)
			VALUES(1,$1,$2,$3,$4,$5,$6)`, cfg.Network, cfg.Address, cfg.Treasury, cfg.Token, maxTransfer, maxCustody); err != nil {
			return nil, err
		}
	}
	var matches bool
	err = tx.QueryRowContext(ctx, `SELECT (network,address,treasury,token,max_transfer,max_custody)=
		($1,$2,$3,$4,$5,$6) FROM event_custody WHERE id=1`,
		cfg.Network, cfg.Address, cfg.Treasury, cfg.Token, maxTransfer, maxCustody).Scan(&matches)
	if err != nil {
		return nil, err
	}
	if !matches {
		return nil, errors.New("real event custody configuration differs from the initialized ledger")
	}
	if err := migratePayoutRules(ctx, tx, false); err != nil {
		return nil, err
	}
	if err := migratePartners(ctx, tx, true); err != nil {
		return nil, err
	}
	if cfg.PartnerTreasury != "" {
		if _, err := tx.ExecContext(ctx, "INSERT INTO event_partner_treasury(id,address) VALUES (1,$1) ON CONFLICT(id) DO NOTHING",
			cfg.PartnerTreasury); err != nil {
			return nil, err
		}
	}
	var pinnedTreasury string
	if err := tx.QueryRowContext(ctx, "SELECT coalesce((SELECT address FROM event_partner_treasury WHERE id=1),'')").Scan(&pinnedTreasury); err != nil {
		return nil, err
	}
	if cfg.PartnerTreasury != "" && cfg.PartnerTreasury != pinnedTreasury {
		return nil, errors.New("partner treasury differs from the initialized ledger")
	}
	cfg.PartnerTreasury = pinnedTreasury
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &Cash{Engine: &Service{db: db, cash: true}, config: cfg, core: newCashCore(cfg)}, nil
}

func validCashAddress(address string) bool {
	return addressFormat.MatchString(address) && address != "0x"+strings.Repeat("0", 40)
}

func (c *Cash) Network() string { return c.config.Network }

func (c *Cash) WalletID(ctx context.Context, address string) (int64, error) {
	address = strings.ToLower(address)
	if !validCashAddress(address) || address == c.config.Address || address == c.config.Treasury || address == c.config.PartnerTreasury {
		return 0, invalid("invalid_event_cash_wallet")
	}
	var id int64
	err := c.Engine.db.QueryRowContext(ctx, `INSERT INTO wallet_users(address) VALUES($1)
		ON CONFLICT(address) DO UPDATE SET address=EXCLUDED.address RETURNING id`, address).Scan(&id)
	return id, err
}

type CashHealth struct {
	Network     string     `json:"network"`
	Address     string     `json:"address"`
	Healthy     bool       `json:"healthy"`
	CheckedAt   *time.Time `json:"checkedAt"`
	Observed    string     `json:"observed"`
	Expected    string     `json:"expected"`
	Unallocated string     `json:"unallocated"`
	Reserve     string     `json:"reserve"`
	Reserved    string     `json:"reserved"`
	MaxTransfer string     `json:"maxTransfer"`
	MaxCustody  string     `json:"maxCustody"`
}

func (c *Cash) Health(ctx context.Context) (CashHealth, error) {
	var result CashHealth
	var observed, expected, unallocated, reserve, reserved, maxTransfer, maxCustody int64
	err := c.Engine.db.QueryRowContext(ctx, `SELECT network,address,
		`+custodyReadySQL+`,
		checked_at, observed, -(SELECT balance FROM event_accounts WHERE account='chain_clearing'),
		(SELECT balance FROM event_accounts WHERE account='unallocated'),
		(SELECT balance FROM event_accounts WHERE account='reserve'),
		(SELECT balance FROM event_accounts WHERE account='reserved'), max_transfer, max_custody
		FROM event_custody c WHERE id=1`).Scan(&result.Network, &result.Address, &result.Healthy,
		&result.CheckedAt, &observed, &expected, &unallocated, &reserve, &reserved, &maxTransfer, &maxCustody)
	result.Observed, result.Expected, result.Unallocated = amount(observed), amount(expected), amount(unallocated)
	result.Reserve, result.Reserved = amount(reserve), amount(reserved)
	result.MaxTransfer, result.MaxCustody = amount(maxTransfer), amount(maxCustody)
	return result, err
}

func requireCustody(ctx context.Context, tx *sql.Tx, value, incoming int64) error {
	var ready, withinCap bool
	err := tx.QueryRowContext(ctx, `SELECT `+custodyReadySQL+`,
		$1<=max_transfer AND -a.balance+$2<=max_custody
		FROM event_custody c CROSS JOIN event_accounts a WHERE id=1 AND a.account='chain_clearing'`,
		value, incoming).Scan(&ready, &withinCap)
	if err != nil {
		return err
	}
	if !ready {
		return conflict("event_cash_reconciliation_paused")
	}
	if value > 0 && !withinCap {
		return conflict("event_cash_limit")
	}
	return nil
}

type CashAction struct {
	Type             string `json:"type"`
	HyperliquidChain string `json:"hyperliquidChain"`
	Destination      string `json:"destination"`
	SourceDex        string `json:"sourceDex"`
	DestinationDex   string `json:"destinationDex"`
	Token            string `json:"token"`
	Amount           string `json:"amount"`
	FromSubAccount   string `json:"fromSubAccount"`
	Nonce            int64  `json:"nonce,omitempty"`
}

func (c *Cash) action(destination, value string, nonce int64) CashAction {
	chain := "Mainnet"
	if c.config.Network == "testnet" {
		chain = "Testnet"
	}
	return CashAction{Type: "sendAsset", HyperliquidChain: chain, Destination: destination,
		SourceDex: "spot", DestinationDex: "spot", Token: c.config.Token, Amount: value, Nonce: nonce}
}

type CashRequest struct {
	ID         string      `json:"id"`
	Kind       string      `json:"kind"`
	Amount     string      `json:"amount"`
	State      string      `json:"state"`
	Wallet     string      `json:"wallet"`
	Hash       string      `json:"hash,omitempty"`
	CreatedAt  time.Time   `json:"createdAt"`
	PreparedBy string      `json:"preparedBy,omitempty"`
	ApprovedBy string      `json:"approvedBy,omitempty"`
	Action     *CashAction `json:"action,omitempty"`
	nonce      int64
	canExport  bool
	user       int64
}

const cashRequestSelect = `SELECT r.id::text,r.kind,r.amount,r.state,u.address,coalesce(r.hash,''),
	r.created_at,coalesce(r.prepared_by,''),coalesce(r.approved_by,''),coalesce(r.nonce,0),r.user_id,
		coalesce(r.approved_at>statement_timestamp()-interval '1 hour',false) AND ` + custodyReadySQL + `
	FROM event_cash_requests r JOIN wallet_users u ON u.id=r.user_id CROSS JOIN event_custody c`

func scanCashRequest(row interface{ Scan(...any) error }) (CashRequest, error) {
	var result CashRequest
	var value int64
	err := row.Scan(&result.ID, &result.Kind, &value, &result.State, &result.Wallet, &result.Hash,
		&result.CreatedAt, &result.PreparedBy, &result.ApprovedBy, &result.nonce, &result.user, &result.canExport)
	result.Amount = amount(value)
	return result, err
}

func (c *Cash) Requests(ctx context.Context, user, before int64) (Page[CashRequest], error) {
	page := Page[CashRequest]{Items: make([]CashRequest, 0)}
	rows, err := c.Engine.db.QueryContext(ctx, cashRequestSelect+` WHERE
		(($1::bigint=0 AND r.kind='withdrawal') OR r.user_id=$1)
		AND ($2::bigint=0 OR r.id<$2) ORDER BY r.id DESC LIMIT $3`, user, before, pageSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		item, err := scanCashRequest(rows)
		if err != nil {
			return page, err
		}
		if len(page.Items) == pageSize {
			page.NextCursor = page.Items[pageSize-1].ID
			break
		}
		if user != 0 {
			item.PreparedBy, item.ApprovedBy = "", ""
			c.attachDepositAction(&item)
		} else if item.State == "approved" && item.Hash == "" && item.canExport {
			action := c.action(item.Wallet, item.Amount, item.nonce)
			item.Action = &action
		}
		page.Items = append(page.Items, item)
	}
	return page, rows.Err()
}

func (c *Cash) Request(ctx context.Context, user int64, key, kind, input string) (CashRequest, error) {
	value, ok := units(input)
	if !ok || !requestPattern.MatchString(key) || (kind != "deposit" && kind != "withdrawal") {
		return CashRequest{}, invalid("invalid_event_cash_request")
	}
	var result CashRequest
	err := c.Engine.update(ctx, func(tx *sql.Tx, _ int64) error {
		var err error
		result, err = scanCashRequest(tx.QueryRowContext(ctx, cashRequestSelect+
			" WHERE r.user_id=$1 AND r.kind=$2 AND r.request_key=$3", user, kind, key))
		if err == nil {
			if result.Amount != amount(value) {
				return conflict("event_request_conflict")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var maxTransfer int64
		if err := tx.QueryRowContext(ctx, "SELECT max_transfer FROM event_custody WHERE id=1").Scan(&maxTransfer); err != nil {
			return err
		}
		if value > maxTransfer {
			return conflict("event_cash_limit")
		}
		if kind == "deposit" {
			if err := requireCustody(ctx, tx, value, value); err != nil {
				return err
			}
		}
		var id, nonce int64
		if kind == "deposit" {
			if err := nextCashNonce(ctx, tx).Scan(&nonce); err != nil {
				return err
			}
		}
		if err := tx.QueryRowContext(ctx, `INSERT INTO event_cash_requests(user_id,request_key,kind,amount,state,nonce)
			VALUES($1,$2,$3,$4,'pending',nullif($5::bigint,0)) RETURNING id`, user, key, kind, value, nonce).Scan(&id); err != nil {
			return err
		}
		if kind == "withdrawal" {
			journal, err := cashJournal(ctx, tx, user, "cash_withdrawal")
			if err != nil {
				return err
			}
			if err := post(ctx, tx, journal, userAccount(user, "funding"), userAccount(user, "withdrawing"), value,
				"event_insufficient_balance"); err != nil {
				return err
			}
		}
		result, err = scanCashRequest(tx.QueryRowContext(ctx, cashRequestSelect+" WHERE r.id=$1", id))
		return err
	})
	if err == nil {
		c.attachDepositAction(&result)
	}
	result.PreparedBy, result.ApprovedBy = "", ""
	return result, err
}

func nextCashNonce(ctx context.Context, tx *sql.Tx) *sql.Row {
	return tx.QueryRowContext(ctx, `UPDATE event_custody SET nonce=greatest(nonce+1,
		(extract(epoch FROM clock_timestamp())*1000)::bigint) WHERE id=1 RETURNING nonce`)
}

func (c *Cash) attachDepositAction(request *CashRequest) {
	if request.Kind == "deposit" && request.State == "pending" && time.Since(request.CreatedAt) < 15*time.Minute {
		action := c.action(c.config.Address, request.Amount, request.nonce)
		request.Action = &action
	}
}

func cashJournal(ctx context.Context, tx *sql.Tx, user int64, kind string) (int64, error) {
	var id int64
	if user != 0 {
		for _, bucket := range []string{"funding", "withdrawing"} {
			if _, err := tx.ExecContext(ctx, "INSERT INTO event_accounts(account) VALUES($1) ON CONFLICT DO NOTHING",
				userAccount(user, bucket)); err != nil {
				return 0, err
			}
		}
	}
	err := tx.QueryRowContext(ctx, "INSERT INTO event_journals(user_id,kind) VALUES(nullif($1::bigint,0),$2) RETURNING id",
		user, kind).Scan(&id)
	return id, err
}

func (c *Cash) Review(ctx context.Context, id int64, subject, operation string) (CashRequest, error) {
	if id < 1 || subject == "" {
		return CashRequest{}, invalid("invalid_event_cash_review")
	}

	var result CashRequest
	err := c.Engine.update(ctx, func(tx *sql.Tx, _ int64) error {
		item, err := scanCashRequest(tx.QueryRowContext(ctx, cashRequestSelect+" WHERE r.id=$1 AND r.kind='withdrawal'", id))
		if err != nil {
			return cashRequestError(err)
		}
		switch operation {
		case "prepare":
			if item.State != "pending" {
				return conflict("event_cash_state_changed")
			}
			_, err = tx.ExecContext(ctx, "UPDATE event_cash_requests SET state='prepared',prepared_by=$2 WHERE id=$1", id, subject)
		case "approve":
			if item.State != "prepared" || item.PreparedBy == subject {
				return conflict("event_cash_independent_approval_required")
			}
			if err := requireCustody(ctx, tx, 0, 0); err != nil {
				return err
			}
			var nonce int64
			err = nextCashNonce(ctx, tx).Scan(&nonce)
			if err == nil {
				_, err = tx.ExecContext(ctx, `UPDATE event_cash_requests SET state='approved',approved_by=$2,
					approved_at=clock_timestamp(),nonce=$3 WHERE id=$1`, id, subject, nonce)
			}
		case "reject":
			if item.State != "pending" && item.State != "prepared" {
				return conflict("event_cash_state_changed")
			}
			value, _ := units(item.Amount)
			journal, err := cashJournal(ctx, tx, item.user, "cash_release")
			if err != nil {
				return err
			}
			if err := post(ctx, tx, journal, userAccount(item.user, "withdrawing"), userAccount(item.user, "funding"), value, ""); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, "UPDATE event_cash_requests SET state='rejected' WHERE id=$1", id)
			if err != nil {
				return err
			}
		default:
			return invalid("invalid_event_cash_review")
		}
		if err != nil {
			return err
		}
		if err := CashAudit(ctx, tx, subject, operation, strconv.FormatInt(id, 10)); err != nil {
			return err
		}
		result, err = scanCashRequest(tx.QueryRowContext(ctx, cashRequestSelect+" WHERE r.id=$1", id))
		return err
	})
	return result, err
}

func cashRequestError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return &Problem{Status: 404, Code: "event_cash_request_not_found"}
	}
	return err
}

func CashAudit(ctx context.Context, tx *sql.Tx, subject, action, resource string) error {
	_, err := tx.ExecContext(ctx, "INSERT INTO event_cash_audit(subject,action,resource) VALUES($1,$2,$3)", subject, action, resource)
	return err
}
