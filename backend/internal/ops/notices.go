package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"vector-perps/backend/internal/publicevent"
)

// Event IDs must follow commit order so a replay cursor cannot skip a late commit.
const noticeEventLock = 1919202870

func lockNoticeEvents(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", noticeEventLock)
	return err
}

func appendNoticeEvent(ctx context.Context, tx *sql.Tx, mode, kind string, inboxID any) (int64, error) {
	var revision any
	if kind == "announcement" {
		version, err := publicevent.Publish(ctx, tx, mode, publicevent.Announcements)
		if err != nil {
			return 0, err
		}
		revision = version
	}
	var id int64
	err := tx.QueryRowContext(ctx, `INSERT INTO notice_events(mode,kind,inbox_id,public_revision)
		VALUES ($1,$2,$3,$4)
		RETURNING coalesce(public_revision,id)`, mode, kind, inboxID, revision).Scan(&id)
	if err == nil {
		_, err = tx.ExecContext(ctx, "SELECT pg_notify('sprout_notice_' || md5(current_schema()), '')")
	}
	return id, err
}

func canManageNotices(w http.ResponseWriter, staff Staff) bool {
	if staff.Role == "operator" || staff.Role == superadminRole {
		return true
	}
	fail(w, http.StatusForbidden, "notice_permission_required")
	return false
}

func noticeMode(w http.ResponseWriter, r *http.Request) (string, bool) {
	mode := r.URL.Query().Get("mode")
	if !validMode(mode) {
		fail(w, http.StatusBadRequest, "invalid_mode")
		return "", false
	}
	return mode, true
}

func validNoticeText(title, body string) bool {
	return title != "" && utf8.RuneCountInString(title) <= 120 &&
		strings.IndexFunc(title, unicode.IsControl) < 0 && body != "" && len(body) <= 4096 &&
		strings.IndexFunc(body, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) < 0
}

func noticeID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusNotFound, "not_found")
	}
	return id, err == nil
}

func (s *Server) noticeError(w http.ResponseWriter, operation string, err error) {
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusNotFound, "not_found")
		return
	}
	s.serverError(w, operation, err)
}

func readNoticePage[T any](ctx context.Context, db *sql.DB, limit int, scan func(scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]T, 0, limit)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
