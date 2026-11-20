package ops

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Transfer struct {
	ID                string          `json:"id"`
	Address           string          `json:"address"`
	Mode              string          `json:"mode"`
	Direction         string          `json:"direction"`
	SourceTxHash      string          `json:"sourceTxHash,omitempty"`
	CoreNonce         string          `json:"coreNonce,omitempty"`
	Status            string          `json:"status"`
	Amount            string          `json:"amount,omitempty"`
	ReceivedAmount    string          `json:"receivedAmount,omitempty"`
	DestinationTxHash string          `json:"destinationTxHash,omitempty"`
	Evidence          json.RawMessage `json:"evidence,omitempty"`
	CreatedAt         time.Time       `json:"createdAt"`
	UpdatedAt         time.Time       `json:"updatedAt"`
	Notes             []TransferNote  `json:"notes,omitempty"`
}

type TransferNote struct {
	Text      string    `json:"text"`
	Subject   string    `json:"subject"`
	CreatedAt time.Time `json:"createdAt"`
}

type scanner interface {
	Scan(...any) error
}

const transferFields = `t.id::text,u.address,u.mode,t.direction,coalesce(t.source_tx_hash,''),coalesce(t.core_nonce,''),
	t.status,coalesce(t.amount,''),coalesce(t.received_amount,''),coalesce(t.destination_tx_hash,''),
	t.created_at,t.updated_at,t.evidence`

const transferRows = "SELECT " + transferFields + " FROM transfers AS t JOIN wallet_users AS u ON t.user_id = u.id"

func transferScan(row scanner, item *Transfer, extras ...any) error {
	var evidence []byte
	values := []any{&item.ID, &item.Address, &item.Mode, &item.Direction, &item.SourceTxHash, &item.CoreNonce,
		&item.Status, &item.Amount, &item.ReceivedAmount, &item.DestinationTxHash, &item.CreatedAt, &item.UpdatedAt, &evidence}
	err := row.Scan(append(values, extras...)...)
	item.Evidence = evidence
	return err
}

func knownStatus(status string) bool {
	switch status {
	case "submitted", "source_confirmed", "bridging", "credited", "needs_review", "failed":
		return true
	default:
		return false
	}
}

type transferInput struct {
	Direction    string `json:"direction"`
	SourceTxHash string `json:"sourceTxHash"`
	CoreNonce    string `json:"coreNonce"`
}

func (req transferInput) identifier() (string, bool) {
	switch req.Direction {
	case "deposit":
		return strings.ToLower(req.SourceTxHash), hashPattern.MatchString(req.SourceTxHash) && req.CoreNonce == ""
	case "withdrawal":
		nonce, err := strconv.ParseUint(req.CoreNonce, 10, 64)
		return req.CoreNonce, err == nil && nonce > 0 && strconv.FormatUint(nonce, 10) == req.CoreNonce && req.SourceTxHash == ""
	default:
		return "", false
	}
}

func (s *Server) registerTransfer(w http.ResponseWriter, r *http.Request) {
	user, ok := s.walletSession(w, r)
	if !ok {
		return
	}
	var req transferInput
	if !readJSON(w, r, &req) {
		return
	}
	key, ok := req.identifier()
	if !ok {
		fail(w, http.StatusBadRequest, "invalid_transfer_identifier")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin transfer registration", err)
		return
	}
	defer tx.Rollback()
	var locked int64
	if err := tx.QueryRowContext(ctx, "SELECT id FROM wallet_users WHERE id = $1 FOR UPDATE", user.ID).Scan(&locked); err != nil {
		s.serverError(w, "lock transfer owner", err)
		return
	}
	statement := transferRows + " WHERE t.user_id = $1 AND t.direction = $2 AND t.external_id = $3"
	var item Transfer
	err = transferScan(tx.QueryRowContext(ctx, statement, user.ID, req.Direction, key), &item)
	if err == nil {
		// Returning a previously recorded identifier is safe even after this wallet reaches its quota.
		writeJSON(w, http.StatusOK, item)
		return
	}
	if !errors.Is(err, sql.ErrNoRows) {
		s.serverError(w, "check existing transfer", err)
		return
	}
	var newTransfers int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM transfers
		WHERE user_id = $1 AND created_at > now() - interval '1 hour'`, user.ID).Scan(&newTransfers); err != nil {
		s.serverError(w, "check recent registrations", err)
		return
	}
	if newTransfers >= 30 {
		fail(w, http.StatusTooManyRequests, "too_many_transfers")
		return
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO transfers
		(user_id,direction,external_id,source_tx_hash,core_nonce) VALUES ($1,$2,$3,nullif($4,''),nullif($5,''))`,
		user.ID, req.Direction, key, strings.ToLower(req.SourceTxHash), req.CoreNonce); err != nil {
		s.serverError(w, "record transfer", err)
		return
	}
	if err := transferScan(tx.QueryRowContext(ctx, statement, user.ID, req.Direction, key), &item); err != nil {
		s.serverError(w, "read registered transfer", err)
		return
	}
	if err := tx.Commit(); err != nil {
		s.serverError(w, "commit registration", err)
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

func (s *Server) walletTransfers(w http.ResponseWriter, r *http.Request) {
	user, ok := s.walletSession(w, r)
	if !ok {
		return
	}
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	rows, err := s.db.QueryContext(r.Context(), transferRows+" WHERE t.user_id=$1 AND t.id<$2 ORDER BY t.id DESC LIMIT $3",
		user.ID, cursor, limit+1)
	s.writeTransferPage(w, rows, err, limit)
}

func (s *Server) listTransfers(w http.ResponseWriter, r *http.Request, _ Staff) {
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	query := r.URL.Query()
	mode, status, direction := query.Get("mode"), query.Get("status"), query.Get("direction")
	search := strings.ToLower(strings.TrimSpace(query.Get("q")))
	if (mode != "" && !validMode(mode)) || (status != "" && !knownStatus(status)) ||
		(direction != "" && direction != "deposit" && direction != "withdrawal") || len(search) > 128 {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	rows, err := s.db.QueryContext(r.Context(), transferRows+` WHERE t.id < $1
		AND ($2 = '' OR u.mode=$2) AND ($3 = '' OR t.status=$3) AND ($4 = '' OR t.direction=$4)
		AND ($5 = '' OR strpos(u.address,$5)>0 OR strpos(t.external_id,$5)>0 OR strpos(t.destination_tx_hash,$5)>0)
		ORDER BY t.id DESC LIMIT $6`, cursor, mode, status, direction, search, limit+1)
	s.writeTransferPage(w, rows, err, limit)
}

func (s *Server) writeTransferPage(w http.ResponseWriter, rows *sql.Rows, err error, limit int) {
	if err != nil {
		s.serverError(w, "read transfers", err)
		return
	}
	defer rows.Close()
	items := make([]Transfer, 0, limit)
	for rows.Next() {
		var item Transfer
		if err := transferScan(rows, &item); err != nil {
			s.serverError(w, "read transfer", err)
			return
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate transfers", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(t Transfer) string { return t.ID }))
}

func (s *Server) getTransfer(w http.ResponseWriter, r *http.Request, _ Staff) {
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_id")
		return
	}
	var item Transfer
	err = transferScan(s.db.QueryRowContext(r.Context(), transferRows+" WHERE t.id=$1", id), &item)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusNotFound, "transfer_not_found")
		return
	}
	if err != nil {
		s.serverError(w, "load transfer", err)
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT note,subject,created_at FROM transfer_notes
		WHERE transfer_id=$1 ORDER BY id DESC LIMIT 100`, id)
	if err != nil {
		s.serverError(w, "load transfer notes", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var note TransferNote
		if err := rows.Scan(&note.Text, &note.Subject, &note.CreatedAt); err != nil {
			s.serverError(w, "read transfer note", err)
			return
		}
		item.Notes = append(item.Notes, note)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate transfer notes", err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) addTransferNote(w http.ResponseWriter, r *http.Request, staff Staff) {
	resource := r.PathValue("id")
	id, err := parseID(resource)
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_id")
		return
	}
	var req struct {
		Text string `json:"text"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	req.Text = strings.TrimSpace(req.Text)
	if req.Text == "" || len(req.Text) > 3000 || strings.ContainsRune(req.Text, 0) {
		fail(w, http.StatusBadRequest, "invalid_note")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin note", err)
		return
	}
	defer tx.Rollback()
	var mode string
	err = tx.QueryRowContext(ctx, `SELECT u.mode FROM transfers t JOIN wallet_users u ON t.user_id=u.id WHERE t.id=$1`, id).Scan(&mode)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusNotFound, "transfer_not_found")
		return
	}
	if err != nil {
		s.serverError(w, "load note target", err)
		return
	}
	note := TransferNote{Text: req.Text, Subject: staff.Subject}
	err = tx.QueryRowContext(ctx, `INSERT INTO transfer_notes(transfer_id,subject,note)
		VALUES ($1,$2,$3) RETURNING created_at`, id, staff.Subject, req.Text).Scan(&note.CreatedAt)
	if err == nil {
		err = audit(ctx, tx, staff.Subject, "add_transfer_note", "transfer/"+resource, mode)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "store transfer note", err)
		return
	}
	writeJSON(w, http.StatusCreated, note)
}

type Observation struct {
	Status            string
	Amount            string
	ReceivedAmount    string
	DestinationTxHash string
	Evidence          json.RawMessage
}

type Observer func(context.Context, Transfer) (Observation, error)

func (s *Server) RunWorker(ctx context.Context, observe Observer) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	cleanup := time.NewTicker(time.Hour)
	defer cleanup.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if observe != nil {
				if err := s.checkTransfer(ctx, observe); err != nil && ctx.Err() == nil {
					s.log.Error("transfer observation failed", "error", err)
				}
			}
		case <-cleanup.C:
			if _, err := s.db.ExecContext(ctx, `DELETE FROM wallet_challenges WHERE expires_at < now();
				DELETE FROM wallet_sessions WHERE expires_at < now();
				DELETE FROM oidc_flows WHERE expires_at < now();
				DELETE FROM staff_sessions WHERE expires_at < now();
				DELETE FROM staff_invitations WHERE expires_at < now();
				DELETE FROM staff_auth_limits WHERE expires_at < now();
				DELETE FROM staff_login_challenges WHERE expires_at < now();`); err != nil && ctx.Err() == nil {
				s.log.Error("purge expired ops sessions", "error", err)
			}
		}
	}
}

func (s *Server) checkTransfer(ctx context.Context, observe Observer) error {
	ctx, done := context.WithTimeout(ctx, 28*time.Second)
	defer done()
	var (
		item    Transfer
		attempt int64
		count   int
	)
	statement := `WITH due AS (
		SELECT id FROM transfers
		WHERE next_check_at<=now() AND status<>'failed'
			AND (first_credited_at IS NULL OR first_credited_at>now()-interval '24 hours')
		ORDER BY next_check_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
	), leased AS (
		UPDATE transfers SET next_check_at=now()+interval '1 minute',attempt=attempt+1
		WHERE id=(SELECT id FROM due) RETURNING *
	) SELECT ` + transferFields + `,t.attempt,t.consecutive_errors FROM leased t JOIN wallet_users u ON t.user_id=u.id`
	err := transferScan(s.db.QueryRowContext(ctx, statement), &item, &attempt, &count)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	obsCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	obs, err := observe(obsCtx, item)
	cancel()
	if err != nil || !validObservation(obs) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Keep every ambiguous record eligible for a retry. RPC errors do not imply a failed transfer.
		delay := 5 << min(count, 6)
		_, updateErr := s.db.ExecContext(ctx, `UPDATE transfers SET consecutive_errors=consecutive_errors+1,
			next_check_at=now()+$3*interval '1 second'
			WHERE id=$1 AND attempt=$2`, item.ID, attempt, delay)
		if updateErr != nil {
			return updateErr
		}
		if err != nil {
			// An observer error can contain private RPC endpoints, so persist no raw error text.
			s.log.Warn("transfer status temporarily unavailable", "transfer", item.ID)
		}
		return nil
	}
	delay := 15
	switch obs.Status {
	case "credited":
		delay = 600
	case "needs_review":
		delay = 300
	}
	_, err = s.db.ExecContext(ctx, `UPDATE transfers SET status=$3, amount=nullif($4,''),received_amount=nullif($5,''),
		destination_tx_hash=nullif($6,''),evidence=coalesce($7::jsonb,evidence),updated_at=now(),consecutive_errors=0,
		next_check_at=now()+$8*interval '1 second',
		first_credited_at=CASE WHEN $3='credited' THEN coalesce(first_credited_at,now()) ELSE NULL END
		WHERE id=$1 AND attempt=$2`, item.ID, attempt, obs.Status, obs.Amount, obs.ReceivedAmount,
		strings.ToLower(obs.DestinationTxHash), nullEvidence(obs.Evidence), delay)
	return err
}

func validObservation(obs Observation) bool {
	if obs.Status == "credited" && (strings.Trim(obs.Amount, "0.") == "" || strings.Trim(obs.ReceivedAmount, "0.") == "" ||
		obs.DestinationTxHash == "" || len(obs.Evidence) == 0) {
		return false
	}
	return knownStatus(obs.Status) && (obs.Amount == "" || amountPattern.MatchString(obs.Amount)) &&
		(obs.ReceivedAmount == "" || amountPattern.MatchString(obs.ReceivedAmount)) &&
		(obs.DestinationTxHash == "" || hashPattern.MatchString(obs.DestinationTxHash)) &&
		(len(obs.Evidence) == 0 || (len(obs.Evidence) <= 32768 && json.Valid(obs.Evidence)))
}

func nullEvidence(value json.RawMessage) any {
	if len(value) == 0 {
		return nil
	}
	return string(value)
}
