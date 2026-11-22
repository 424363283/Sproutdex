package ops

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

type Revision struct {
	ID               string     `json:"id"`
	Mode             string     `json:"mode"`
	Revision         int        `json:"revision"`
	BaseRevision     int        `json:"baseRevision"`
	Status           string     `json:"status"`
	DepositEnabled   bool       `json:"depositEnabled"`
	Announcement     string     `json:"announcement"`
	FeeRateTenthsBps *int       `json:"feeRateTenthsBps"`
	CreatedBy        string     `json:"createdBy"`
	CreatedByName    string     `json:"createdByName,omitempty"`
	ApprovedBy       string     `json:"approvedBy,omitempty"`
	ApprovedByName   string     `json:"approvedByName,omitempty"`
	CreatedAt        time.Time  `json:"createdAt"`
	PublishedAt      *time.Time `json:"publishedAt,omitempty"`
}

const configFields = `id::text,mode,revision,base_revision,status,deposit_enabled,announcement,fee_rate,
	created_by,coalesce(approved_by,''),created_at,published_at`
const configRows = "SELECT " + configFields + " FROM config_revisions"

func configScan(row scanner, item *Revision, extra ...any) error {
	fields := []any{&item.ID, &item.Mode, &item.Revision, &item.BaseRevision, &item.Status, &item.DepositEnabled,
		&item.Announcement, &item.FeeRateTenthsBps, &item.CreatedBy, &item.ApprovedBy, &item.CreatedAt, &item.PublishedAt}
	return row.Scan(append(fields, extra...)...)
}

func (s *Server) publishedConfig(w http.ResponseWriter, r *http.Request) {
	if !secureEqual(r.Header.Get("Authorization"), "Bearer "+s.internalToken) {
		fail(w, http.StatusUnauthorized, "service_auth_required")
		return
	}
	mode := r.URL.Query().Get("mode")
	if !validMode(mode) {
		fail(w, http.StatusBadRequest, "invalid_mode")
		return
	}
	var active Revision
	err := configScan(s.db.QueryRowContext(r.Context(), configRows+" WHERE mode=$1 AND status='published'", mode), &active)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusNotFound, "config_not_published")
		return
	}
	if err != nil {
		s.serverError(w, "fetch published configuration", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"mode": mode, "revision": active.Revision,
		"funding":          map[string]any{"depositEnabled": active.DepositEnabled, "announcement": active.Announcement},
		"feeRateTenthsBps": active.FeeRateTenthsBps})
}

func (s *Server) listConfig(w http.ResponseWriter, r *http.Request, _ Staff) {
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	mode := r.URL.Query().Get("mode")
	status := r.URL.Query().Get("status")
	if mode != "" && !validMode(mode) {
		fail(w, http.StatusBadRequest, "invalid_mode")
		return
	}
	if status != "" && status != "draft" && status != "published" && status != "superseded" {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT `+configFields+`,
		coalesce((SELECT coalesce(nullif(display_name,''),username) FROM staff_credentials WHERE subject=config_revisions.created_by),''),
		coalesce((SELECT coalesce(nullif(display_name,''),username) FROM staff_credentials WHERE subject=config_revisions.approved_by),'')
		FROM config_revisions WHERE id<$1 AND ($2='' OR mode=$2)
		AND ($3='' OR status=$3) ORDER BY config_revisions.id DESC LIMIT $4`, cursor, mode, status, limit+1)
	if err != nil {
		s.serverError(w, "list configuration", err)
		return
	}
	defer rows.Close()
	items := make([]Revision, 0, limit)
	for rows.Next() {
		var item Revision
		if err := configScan(rows, &item, &item.CreatedByName, &item.ApprovedByName); err != nil {
			s.serverError(w, "read configuration", err)
			return
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate configuration", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(r Revision) string { return r.ID }))
}

func lockConfiguration(ctx context.Context, tx *sql.Tx, mode string) error {
	key := 1919202870
	if mode == "testnet" {
		key++
	}
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1::bigint)", key)
	return err
}

func recordVersion(ctx context.Context, tx *sql.Tx, item *Revision) error {
	return configScan(tx.QueryRowContext(ctx, `INSERT INTO config_revisions
		(mode,revision,base_revision,status,deposit_enabled,announcement,fee_rate,created_by,approved_by,published_at)
		VALUES ($1,(SELECT coalesce(max(revision),0)+1 FROM config_revisions WHERE mode=$1),$2,$3,$4,$5,$6,$7,
			nullif($8,''),CASE WHEN $3='published' THEN now() ELSE NULL END)
		RETURNING `+configFields, item.Mode, item.BaseRevision, item.Status, item.DepositEnabled, item.Announcement,
		item.FeeRateTenthsBps, item.CreatedBy, item.ApprovedBy), item)
}

func activeRevision(ctx context.Context, tx *sql.Tx, mode string) (int, error) {
	var revision int
	err := tx.QueryRowContext(ctx, `SELECT coalesce(
		(SELECT revision FROM config_revisions WHERE mode=$1 AND status='published'),0)`, mode).Scan(&revision)
	return revision, err
}

func runtimeFee(raw json.RawMessage) (*int, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	var rate *int
	if err := json.Unmarshal(raw, &rate); err != nil || (rate != nil && (*rate < 1 || *rate > 100)) {
		return nil, false
	}
	return rate, true
}

func (s *Server) newDraft(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != "operator" && staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "operator_required")
		return
	}
	var req struct {
		Mode             string          `json:"mode"`
		BaseRevision     *int            `json:"baseRevision"`
		DepositEnabled   *bool           `json:"depositEnabled"`
		Announcement     string          `json:"announcement"`
		FeeRateTenthsBps json.RawMessage `json:"feeRateTenthsBps"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	rate, validRate := runtimeFee(req.FeeRateTenthsBps)
	req.Announcement = strings.TrimSpace(req.Announcement)
	if !validMode(req.Mode) || req.DepositEnabled == nil || !validRate || len(req.Announcement) > 600 || strings.ContainsRune(req.Announcement, 0) {
		fail(w, http.StatusBadRequest, "invalid_config")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin configuration draft", err)
		return
	}
	defer tx.Rollback()
	if err := lockConfiguration(ctx, tx, req.Mode); err != nil {
		s.serverError(w, "lock configuration mode", err)
		return
	}
	base, err := activeRevision(ctx, tx, req.Mode)
	if err != nil {
		s.serverError(w, "read current configuration", err)
		return
	}
	if req.BaseRevision != nil && *req.BaseRevision != base {
		fail(w, http.StatusConflict, "stale_config_revision")
		return
	}
	item := Revision{Mode: req.Mode, BaseRevision: base, Status: "draft", DepositEnabled: *req.DepositEnabled,
		Announcement: req.Announcement, FeeRateTenthsBps: rate, CreatedBy: staff.Subject}
	if err := recordVersion(ctx, tx, &item); err != nil {
		s.serverError(w, "create configuration draft", err)
		return
	}
	if err = audit(ctx, tx, staff.Subject, "create_config_draft", "config/"+item.ID, item.Mode); err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "commit draft", err)
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) publishDraft(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role == "support" {
		fail(w, http.StatusForbidden, "approver_required")
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_id")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin publish", err)
		return
	}
	defer tx.Rollback()
	var mode string
	err = tx.QueryRowContext(ctx, "SELECT mode FROM config_revisions WHERE id=$1", id).Scan(&mode)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusNotFound, "config_not_found")
		return
	}
	if err != nil {
		s.serverError(w, "load configuration mode", err)
		return
	}
	if mode == "mainnet" && staff.Role != "approver" && staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "approver_required")
		return
	}
	if err := lockConfiguration(ctx, tx, mode); err != nil {
		s.serverError(w, "lock configuration publication", err)
		return
	}
	var draft Revision
	if err := configScan(tx.QueryRowContext(ctx, configRows+" WHERE id=$1", id), &draft); err != nil {
		s.serverError(w, "load configuration draft", err)
		return
	}
	if draft.Status != "draft" {
		fail(w, http.StatusConflict, "config_not_a_draft")
		return
	}
	if mode == "mainnet" && draft.CreatedBy == staff.Subject {
		fail(w, http.StatusForbidden, "separate_approver_required")
		return
	}
	base, err := activeRevision(ctx, tx, mode)
	if err != nil {
		s.serverError(w, "check base revision", err)
		return
	}
	if draft.BaseRevision != base {
		fail(w, http.StatusConflict, "stale_config_revision")
		return
	}
	if _, err := tx.ExecContext(ctx, `UPDATE config_revisions SET status='superseded' WHERE mode=$1 AND status='published'`, mode); err != nil {
		s.serverError(w, "supersede active configuration", err)
		return
	}
	statement := `UPDATE config_revisions SET status='published',approved_by=$2,published_at=now() WHERE id=$1 RETURNING ` + configFields
	if err := configScan(tx.QueryRowContext(ctx, statement, id, staff.Subject), &draft); err != nil {
		s.serverError(w, "publish configuration", err)
		return
	}
	if err = audit(ctx, tx, staff.Subject, "publish_config", "config/"+draft.ID, mode); err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "commit publication", err)
		return
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) pauseDeposits(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role == "support" {
		fail(w, http.StatusForbidden, "operator_required")
		return
	}
	var req struct {
		Mode string `json:"mode"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !validMode(req.Mode) {
		fail(w, http.StatusBadRequest, "invalid_mode")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin pause", err)
		return
	}
	defer tx.Rollback()
	if err := lockConfiguration(ctx, tx, req.Mode); err != nil {
		s.serverError(w, "lock pause", err)
		return
	}
	var active Revision
	err = configScan(tx.QueryRowContext(ctx, configRows+" WHERE mode=$1 AND status='published'", req.Mode), &active)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusConflict, "config_not_published")
		return
	}
	if err != nil {
		s.serverError(w, "read pause configuration", err)
		return
	}
	if !active.DepositEnabled {
		writeJSON(w, http.StatusOK, active)
		return
	}
	if _, err := tx.ExecContext(ctx, "UPDATE config_revisions SET status='superseded' WHERE id=$1", active.ID); err != nil {
		s.serverError(w, "supersede paused revision", err)
		return
	}
	item := Revision{Mode: req.Mode, BaseRevision: active.Revision, Status: "published", Announcement: active.Announcement,
		FeeRateTenthsBps: active.FeeRateTenthsBps, CreatedBy: staff.Subject, ApprovedBy: staff.Subject}
	if err := recordVersion(ctx, tx, &item); err != nil {
		s.serverError(w, "record emergency pause", err)
		return
	}
	if err = audit(ctx, tx, staff.Subject, "pause_deposits", "config/"+item.ID, item.Mode); err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "commit emergency pause", err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}
