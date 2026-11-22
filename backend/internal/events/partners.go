package events

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/base32"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed partners.sql
var partnerSchema string

var partnerCodePattern = regexp.MustCompile(`^[A-Z2-7]{10}$`)
var partnerRates = [3]int{60, 30, 10}

func migratePartners(ctx context.Context, tx *sql.Tx, cash bool) error {
	var present bool
	if err := tx.QueryRowContext(ctx, "SELECT to_regclass('event_partner_policy') IS NOT NULL").Scan(&present); err != nil || present {
		return err
	}
	if _, err := tx.ExecContext(ctx, partnerSchema); err != nil {
		return err
	}
	if !cash {
		return nil
	}
	_, err := tx.ExecContext(ctx, `ALTER TABLE event_cash_receipts DROP CONSTRAINT event_cash_receipts_effect_check,
		ADD CONSTRAINT event_cash_receipts_effect_check CHECK (effect IN ('unmatched','deposit','reserve','unallocated','withdrawal','partner'))`)
	return err
}

type Partner struct {
	ID        string    `json:"id"`
	Address   string    `json:"address,omitempty"`
	Code      string    `json:"code,omitempty"`
	ParentID  string    `json:"parentId,omitempty"`
	Depth     int       `json:"depth"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"createdAt"`
}

type PartnerReferral struct {
	BoundAt   time.Time `json:"boundAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type PartnerEntry struct {
	OrderID  string     `json:"orderId"`
	Level    int        `json:"level"`
	Amount   string     `json:"amount"`
	State    string     `json:"state"`
	EarnedAt *time.Time `json:"earnedAt,omitempty"`
}

type PartnerTeam struct {
	Level     int   `json:"level"`
	Partners  int64 `json:"partners"`
	Customers int64 `json:"customers"`
}

type PartnerState struct {
	ProgramEnabled  bool             `json:"programEnabled"`
	Partner         *Partner         `json:"partner,omitempty"`
	Referral        *PartnerReferral `json:"referral,omitempty"`
	DirectCustomers int64            `json:"directCustomers"`
	DirectPartners  int64            `json:"directPartners"`
	Pending         string           `json:"pending"`
	Credited        string           `json:"credited"`
	RatesBps        [3]int           `json:"ratesBps"`
	Entries         []PartnerEntry   `json:"entries"`
	Team            []PartnerTeam    `json:"team"`
}

func (s *Service) PartnerState(ctx context.Context, user int64) (PartnerState, error) {
	result := PartnerState{Pending: "0", Credited: "0", RatesBps: partnerRates, Entries: []PartnerEntry{}, Team: []PartnerTeam{}}
	if err := s.db.QueryRowContext(ctx, "SELECT enabled FROM event_partner_policy WHERE id=1").Scan(&result.ProgramEnabled); err != nil {
		return result, err
	}
	var referral PartnerReferral
	err := s.db.QueryRowContext(ctx, `SELECT bound_at,expires_at FROM event_partner_referrals WHERE customer_id=$1`, user).
		Scan(&referral.BoundAt, &referral.ExpiresAt)
	if err == nil {
		result.Referral = &referral
	} else if !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	var p Partner
	err = s.db.QueryRowContext(ctx, `SELECT user_id::text,code,coalesce(parent_id::text,''),depth,status,created_at
		FROM event_partners WHERE user_id=$1`, user).Scan(&p.ID, &p.Code, &p.ParentID, &p.Depth, &p.Status, &p.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	if p.Status != "active" {
		p.Code = ""
	}
	result.Partner = &p
	var pending, credited int64
	err = s.db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM event_partner_referrals WHERE partner_id=$1),
		(SELECT count(*) FROM event_partners WHERE parent_id=$1 AND status='active'),
		coalesce(sum(amount) FILTER (WHERE state='earned'),0),
		coalesce(sum(amount) FILTER (WHERE state='credited'),0)
		FROM event_partner_accruals WHERE partner_id=$1`, user).Scan(&result.DirectCustomers, &result.DirectPartners, &pending, &credited)
	if err != nil {
		return result, err
	}
	result.Pending, result.Credited = amount(pending), amount(credited)
	if p.Status == "active" {
		result.Team, err = s.partnerTeam(ctx, user)
		if err != nil {
			return result, err
		}
	}
	rows, err := s.db.QueryContext(ctx, `SELECT order_id::text,level,amount,state,earned_at
		FROM event_partner_accruals WHERE partner_id=$1 AND state IN ('earned','credited')
		ORDER BY order_id DESC LIMIT 50`, user)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var entry PartnerEntry
		var value int64
		if err := rows.Scan(&entry.OrderID, &entry.Level, &value, &entry.State, &entry.EarnedAt); err != nil {
			return result, err
		}
		entry.Amount = amount(value)
		result.Entries = append(result.Entries, entry)
	}
	return result, rows.Err()
}

func (s *Service) partnerTeam(ctx context.Context, user int64) ([]PartnerTeam, error) {
	rows, err := s.db.QueryContext(ctx, `WITH RECURSIVE team AS (
		SELECT user_id,1 AS level FROM event_partners WHERE user_id=$1
		UNION ALL SELECT child.user_id,t.level+1 FROM team t
		JOIN event_partners child ON child.parent_id=t.user_id AND child.status='active' WHERE t.level<3
	) SELECT numbers.level,count(DISTINCT t.user_id) FILTER (WHERE t.user_id<>$1),count(r.customer_id)
	FROM generate_series(1,3) numbers(level) LEFT JOIN team t ON t.level=numbers.level
	LEFT JOIN event_partner_referrals r ON r.partner_id=t.user_id AND r.expires_at>statement_timestamp()
	GROUP BY numbers.level ORDER BY numbers.level`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []PartnerTeam
	for rows.Next() {
		var item PartnerTeam
		if err := rows.Scan(&item.Level, &item.Partners, &item.Customers); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func resolvePartnerCode(ctx context.Context, tx *sql.Tx, raw string) (int64, int, error) {
	code := strings.ToUpper(strings.TrimSpace(raw))
	var id int64
	var depth int
	if !partnerCodePattern.MatchString(code) {
		return 0, 0, invalid("invalid_partner_code")
	}
	err := tx.QueryRowContext(ctx, "SELECT user_id,depth FROM event_partners WHERE code=$1 AND status='active'", code).Scan(&id, &depth)
	if errors.Is(err, sql.ErrNoRows) {
		err = invalid("invalid_partner_code")
	}
	return id, depth, err
}

func (s *Service) ApplyPartner(ctx context.Context, user int64, sponsor string) error {
	var random [6]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	code := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(random[:])
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var existing bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM event_partners WHERE user_id=$1)", user).Scan(&existing); err != nil || existing {
			return err
		}
		var parent any
		depth := 1
		if strings.TrimSpace(sponsor) != "" {
			id, parentDepth, err := resolvePartnerCode(ctx, tx, sponsor)
			if err != nil {
				return err
			}
			if id == user || parentDepth >= len(partnerRates) {
				return invalid("invalid_partner_sponsor")
			}
			parent, depth = id, parentDepth+1
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO event_partners(user_id,parent_id,code,depth)
			VALUES ($1,$2,$3,$4) ON CONFLICT(user_id) DO NOTHING`, user, parent, code, depth)
		return err
	})
}

func (s *Service) BindPartnerReferral(ctx context.Context, customer int64, code string) error {
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var existing string
		err := tx.QueryRowContext(ctx, `SELECT p.code FROM event_partner_referrals r
			JOIN event_partners p ON p.user_id=r.partner_id WHERE r.customer_id=$1`, customer).Scan(&existing)
		if err == nil {
			if existing == strings.ToUpper(strings.TrimSpace(code)) {
				return nil
			}
			return conflict("partner_referral_already_bound")
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		id, _, err := resolvePartnerCode(ctx, tx, code)
		if err != nil {
			return err
		}
		var excluded bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM event_partners WHERE user_id=$1)
			OR EXISTS(SELECT 1 FROM event_orders WHERE user_id=$1)
			OR EXISTS(SELECT 1 FROM event_order_requests WHERE user_id=$1)`, customer).Scan(&excluded); err != nil {
			return err
		}
		if id == customer || excluded {
			return conflict("partner_referral_ineligible")
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO event_partner_referrals(customer_id,partner_id) VALUES ($1,$2)", customer, id)
		return err
	})
}

type PartnerPolicy struct {
	Revision      int64  `json:"revision"`
	Enabled       bool   `json:"enabled"`
	DailyLimit    string `json:"dailyLimit"`
	CustomerLimit string `json:"customerLimit"`
}

type PartnerAdminState struct {
	Policy       PartnerPolicy `json:"policy"`
	Budget       string        `json:"budget"`
	Locked       string        `json:"locked"`
	DayCommitted string        `json:"dayCommitted"`
	Credited     string        `json:"credited"`
	Treasury     string        `json:"treasury,omitempty"`
	Items        []Partner     `json:"items"`
	NextCursor   string        `json:"nextCursor,omitempty"`
}

func (s *Service) PartnerAdmin(ctx context.Context, after int64) (PartnerAdminState, error) {
	result := PartnerAdminState{Items: []Partner{}}
	var daily, customer, budget, locked, today, credited int64
	err := s.db.QueryRowContext(ctx, `SELECT revision,enabled,daily_limit,customer_limit,
		(SELECT balance FROM event_accounts WHERE account='partner_budget'),
		(SELECT balance FROM event_accounts WHERE account='partner_locked'),
		(SELECT coalesce(sum(amount),0) FROM event_partner_accruals WHERE state<>'released'
			AND budget_day=(statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date),
		(SELECT coalesce(sum(amount),0) FROM event_partner_accruals WHERE state='credited'),
		coalesce((SELECT address FROM event_partner_treasury WHERE id=1),'')
		FROM event_partner_policy WHERE id=1`).Scan(&result.Policy.Revision, &result.Policy.Enabled, &daily, &customer,
		&budget, &locked, &today, &credited, &result.Treasury)
	if err != nil {
		return result, err
	}
	result.Policy.DailyLimit, result.Policy.CustomerLimit = amount(daily), amount(customer)
	result.Budget, result.Locked, result.DayCommitted, result.Credited = amount(budget), amount(locked), amount(today), amount(credited)
	rows, err := s.db.QueryContext(ctx, `SELECT p.user_id::text,w.address,p.code,coalesce(p.parent_id::text,''),p.depth,p.status,p.created_at
		FROM event_partners p JOIN wallet_users w ON w.id=p.user_id
		WHERE ($1=0 OR p.user_id<$1) ORDER BY p.user_id DESC LIMIT 51`, after)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var p Partner
		if err := rows.Scan(&p.ID, &p.Address, &p.Code, &p.ParentID, &p.Depth, &p.Status, &p.CreatedAt); err != nil {
			return result, err
		}
		if len(result.Items) == 50 {
			result.NextCursor = result.Items[49].ID
			break
		}
		result.Items = append(result.Items, p)
	}
	return result, rows.Err()
}

func (s *Service) SavePartnerPolicy(ctx context.Context, input PartnerPolicy, audit Audit) error {
	daily, dailyOK := units(input.DailyLimit)
	customer, customerOK := units(input.CustomerLimit)
	if !dailyOK || !customerOK || customer > daily || daily > 200*micro || customer > 5*micro || input.Revision <= 0 {
		return invalid("invalid_partner_policy")
	}
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var ready bool
		if input.Enabled {
			if err := tx.QueryRowContext(ctx, `SELECT (SELECT balance>0 FROM event_accounts WHERE account='partner_budget')
				AND (NOT $1::boolean OR EXISTS(SELECT 1 FROM event_partner_treasury))`, s.cash).Scan(&ready); err != nil {
				return err
			}
			if !ready {
				return conflict("partner_budget_unfunded")
			}
		}
		var revision int64
		err := tx.QueryRowContext(ctx, `UPDATE event_partner_policy SET revision=revision+1,enabled=$2,daily_limit=$3,customer_limit=$4
			WHERE id=1 AND revision=$1 RETURNING revision`, input.Revision, input.Enabled, daily, customer).Scan(&revision)
		if errors.Is(err, sql.ErrNoRows) {
			return conflict("partner_policy_changed")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, revision)
	})
}

func (s *Service) ReviewPartner(ctx context.Context, id int64, action string, audit Audit) error {
	type change struct{ previous, next string }
	transitions := map[string]change{
		"approve": {"pending", "active"}, "reject": {"pending", "rejected"},
		"suspend": {"active", "suspended"}, "restore": {"suspended", "active"},
	}
	next, ok := transitions[action]
	if !ok || id <= 0 {
		return invalid("invalid_partner_review")
	}
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var changed int64
		err := tx.QueryRowContext(ctx, `UPDATE event_partners p SET status=$3 WHERE p.user_id=$1 AND p.status=$2
			AND ($3<>'active' OR p.parent_id IS NULL OR EXISTS(SELECT 1 FROM event_partners a WHERE a.user_id=p.parent_id AND a.status='active'))
			RETURNING p.user_id`, id, next.previous, next.next).Scan(&changed)
		if errors.Is(err, sql.ErrNoRows) {
			return conflict("partner_state_changed")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, changed)
	})
}

func (s *Service) FundDemoPartners(ctx context.Context, valueText, key string, audit Audit) error {
	value, valid := units(valueText)
	if s.cash || !valid || !requestPattern.MatchString(key) {
		return invalid("invalid_partner_funding")
	}
	key = "partner-demo:" + key
	return s.update(ctx, func(tx *sql.Tx, _ int64) error {
		var journal int64
		var saved string
		err := tx.QueryRowContext(ctx, `SELECT id,fingerprint FROM event_journals WHERE kind='partner_funding' AND request_key=$1`, key).
			Scan(&journal, &saved)
		if err == nil {
			if saved != strconv.FormatInt(value, 10) {
				return conflict("event_request_conflict")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err := tx.QueryRowContext(ctx, `INSERT INTO event_journals(kind,request_key,fingerprint)
			VALUES ('partner_funding',$1,$2) RETURNING id`, key, strconv.FormatInt(value, 10)).Scan(&journal); err != nil {
			return err
		}
		if err := post(ctx, tx, journal, "issuance", "partner_budget", value, ""); err != nil {
			return err
		}
		return audit(ctx, tx, journal)
	})
}
