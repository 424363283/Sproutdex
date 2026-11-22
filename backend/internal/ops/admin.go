package ops

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"time"
)

type userProfile struct {
	ID         string    `json:"id"`
	Address    string    `json:"address"`
	Mode       string    `json:"mode"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt"`
}

func (s *Server) fundingStats(w http.ResponseWriter, r *http.Request, _ Staff) {
	mode := r.URL.Query().Get("mode")
	if mode != "" && !validMode(mode) {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	var stats struct {
		Queued          int64      `json:"queued"`
		NeedsReview     int64      `json:"needsReview"`
		OldestPendingAt *time.Time `json:"oldestPendingAt"`
	}
	err := s.db.QueryRowContext(r.Context(), `SELECT
		count(*) FILTER (WHERE t.status IN ('submitted','source_confirmed','bridging')),
		count(*) FILTER (WHERE t.status='needs_review'),
		min(t.created_at) FILTER (WHERE t.status IN ('submitted','source_confirmed','bridging','needs_review'))
		FROM transfers t JOIN wallet_users u ON u.id=t.user_id
		WHERE t.status NOT IN ('credited','failed') AND ($1='' OR u.mode=$1)`, mode).
		Scan(&stats.Queued, &stats.NeedsReview, &stats.OldestPendingAt)
	if err != nil {
		s.serverError(w, "read funding backlog", err)
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func (s *Server) listUsers(w http.ResponseWriter, r *http.Request, _ Staff) {
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	mode := r.URL.Query().Get("mode")
	search := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	if (mode != "" && !validMode(mode)) || len(search) > 100 {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT id::text,address,mode,created_at,last_seen_at FROM wallet_users
		WHERE id<$1 AND ($2='' OR mode=$2) AND ($3='' OR strpos(address,$3)>0)
		ORDER BY id DESC LIMIT $4`, cursor, mode, search, limit+1)
	if err != nil {
		s.serverError(w, "list verified users", err)
		return
	}
	defer rows.Close()
	items := make([]userProfile, 0, limit)
	for rows.Next() {
		var item userProfile
		if err := rows.Scan(&item.ID, &item.Address, &item.Mode, &item.CreatedAt, &item.LastSeenAt); err != nil {
			s.serverError(w, "read verified user", err)
			return
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate verified users", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(u userProfile) string { return u.ID }))
}

type sqlExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func audit(ctx context.Context, exec sqlExecutor, subject, action, resource, mode string) error {
	_, err := exec.ExecContext(ctx, "INSERT INTO audit_events(subject,action,resource,mode) VALUES ($1,$2,$3,nullif($4,''))",
		subject, action, resource, mode)
	return err
}

type auditEvent struct {
	ID          string    `json:"id"`
	Subject     string    `json:"subject"`
	SubjectName string    `json:"subjectName,omitempty"`
	Action      string    `json:"action"`
	Resource    string    `json:"resource"`
	Mode        string    `json:"mode,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
}

func (s *Server) listAudit(w http.ResponseWriter, r *http.Request, _ Staff) {
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	mode := r.URL.Query().Get("mode")
	search := strings.TrimSpace(r.URL.Query().Get("q"))
	if (mode != "" && !validMode(mode)) || len(search) > 128 {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT a.id::text,a.subject,coalesce(nullif(c.display_name,''),c.username,''),
		a.action,a.resource,coalesce(a.mode,''),a.created_at
		FROM audit_events a LEFT JOIN staff_credentials c ON c.subject=a.subject
		WHERE a.id<$1 AND ($2='' OR a.mode=$2)
		AND ($3='' OR strpos(a.subject,$3)>0 OR strpos(a.resource,$3)>0 OR strpos(a.action,$3)>0
			OR strpos(lower(c.display_name),lower($3))>0 OR strpos(lower(c.username),lower($3))>0)
		ORDER BY a.id DESC LIMIT $4`, cursor, mode, search, limit+1)
	if err != nil {
		s.serverError(w, "list audit logs", err)
		return
	}
	defer rows.Close()
	items := make([]auditEvent, 0, limit)
	for rows.Next() {
		var item auditEvent
		if err := rows.Scan(&item.ID, &item.Subject, &item.SubjectName, &item.Action, &item.Resource, &item.Mode, &item.CreatedAt); err != nil {
			s.serverError(w, "read audit log", err)
			return
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate audit logs", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(a auditEvent) string { return a.ID }))
}
