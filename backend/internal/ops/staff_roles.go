package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lib/pq"
)

const localStaffPrefix = "local:"
const superadminRole = "superadmin"

type staffRoleQuerier interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func validStaffSubject(subject string) bool {
	return subject != "" && len(subject) <= 255 && subject == strings.TrimSpace(subject) && utf8.ValidString(subject) &&
		strings.IndexFunc(subject, unicode.IsControl) < 0
}

func assignableStaffRole(role string) bool {
	return role == "support" || role == "operator" || role == "approver"
}

func (s *Server) configuredStaffRole(subject string) string {
	if s.oidc == nil || strings.HasPrefix(subject, localStaffPrefix) {
		return ""
	}
	return s.oidc.roles[subject]
}

func (s *Server) oidcStaffScope() string {
	if s.oidc == nil {
		return ""
	}
	return s.oidc.scope
}

func (s *Server) effectiveStaffRole(subject string, override sql.NullString) string {
	fallback := s.configuredStaffRole(subject)
	if fallback == superadminRole {
		return fallback
	}
	if !strings.HasPrefix(subject, localStaffPrefix) && (!assignableStaffRole(fallback) || override.String == superadminRole) {
		return ""
	}
	if override.Valid {
		return override.String
	}
	return fallback
}

func (s *Server) staffRole(ctx context.Context, subject string) (string, error) {
	return s.resolveStaffRole(ctx, s.db, subject)
}

func (s *Server) resolveStaffRole(ctx context.Context, q staffRoleQuerier, subject string) (string, error) {
	fallback := s.configuredStaffRole(subject)
	if fallback == superadminRole {
		return fallback, nil
	}
	local := strings.HasPrefix(subject, localStaffPrefix)
	if !local && !assignableStaffRole(fallback) {
		return "", nil
	}

	scope := ""
	if !local {
		scope = s.oidcStaffScope()
	}
	var role string
	err := q.QueryRowContext(ctx, `SELECT role FROM staff_roles WHERE subject=$1 AND auth_scope=$2
		AND (NOT $3 OR EXISTS (SELECT 1 FROM staff_credentials WHERE subject=$1))`, subject, scope, local).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return fallback, nil
	}
	return s.effectiveStaffRole(subject, sql.NullString{String: role, Valid: err == nil}), err
}

func lockStaffSubject(ctx context.Context, tx *sql.Tx, subject string) error {
	_, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(1562880775, pg_catalog.hashtext($1))", subject)
	return err
}

type staffRoleEntry struct {
	Subject   string     `json:"subject"`
	Name      string     `json:"name,omitempty"`
	Role      string     `json:"role"`
	Source    string     `json:"source"`
	UpdatedAt *time.Time `json:"updatedAt,omitempty"`
}

func (s *Server) listStaff(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "superadmin_required")
		return
	}

	items := make([]staffRoleEntry, 0)
	oidcSubjects := make([]string, 0)
	if s.oidc != nil {
		for subject, role := range s.oidc.roles {
			if !strings.HasPrefix(subject, localStaffPrefix) && (assignableStaffRole(role) || role == superadminRole) {
				oidcSubjects = append(oidcSubjects, subject)
			}
		}
	}
	rows, err := s.db.QueryContext(r.Context(), `WITH identities AS (
		SELECT subject, coalesce(nullif(display_name,''),username) AS name, 'local' AS source, '' AS auth_scope FROM staff_credentials
		UNION ALL
		SELECT subject, '' AS name, 'oidc' AS source, $2::text AS auth_scope FROM unnest($1::text[]) AS ids(subject)
	)
	SELECT i.subject, i.name, i.source, sr.role, sr.updated_at FROM identities i
	LEFT JOIN staff_roles sr ON sr.subject=i.subject AND sr.auth_scope=i.auth_scope`, pq.Array(oidcSubjects), s.oidcStaffScope())
	if err != nil {
		s.serverError(w, "list staff roles", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var entry staffRoleEntry
		var override sql.NullString
		if err := rows.Scan(&entry.Subject, &entry.Name, &entry.Source, &override, &entry.UpdatedAt); err != nil {
			s.serverError(w, "read staff role", err)
			return
		}
		entry.Role = s.effectiveStaffRole(entry.Subject, override)
		items = append(items, entry)
	}
	if err := rows.Err(); err != nil {
		s.serverError(w, "iterate staff roles", err)
		return
	}
	sort.Slice(items, func(i, j int) bool {
		if iRoot, jRoot := items[i].Role == superadminRole, items[j].Role == superadminRole; iRoot != jRoot {
			return iRoot
		}
		return items[i].Subject < items[j].Subject
	})
	writeJSON(w, http.StatusOK, struct {
		Items []staffRoleEntry `json:"items"`
	}{Items: items})
}

func (s *Server) changeStaffRole(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "superadmin_required")
		return
	}
	var req struct {
		Subject string  `json:"subject"`
		Role    *string `json:"role"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if !validStaffSubject(req.Subject) || req.Role == nil || (*req.Role != "" && !assignableStaffRole(*req.Role)) {
		fail(w, http.StatusBadRequest, "invalid_staff_role")
		return
	}
	if staff.Subject == req.Subject || s.configuredStaffRole(req.Subject) == superadminRole {
		fail(w, http.StatusForbidden, "staff_role_protected")
		return
	}
	if !strings.HasPrefix(req.Subject, localStaffPrefix) && !assignableStaffRole(s.configuredStaffRole(req.Subject)) {
		fail(w, http.StatusNotFound, "staff_not_found")
		return
	}

	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.serverError(w, "begin staff role change", err)
		return
	}
	defer tx.Rollback()
	if err := lockStaffSubject(ctx, tx, req.Subject); err != nil {
		s.serverError(w, "lock staff role", err)
		return
	}
	local := strings.HasPrefix(req.Subject, localStaffPrefix)
	if local {
		var subject string
		err := tx.QueryRowContext(ctx, "SELECT subject FROM staff_credentials WHERE subject=$1", req.Subject).Scan(&subject)
		if errors.Is(err, sql.ErrNoRows) {
			fail(w, http.StatusNotFound, "staff_not_found")
			return
		}
		if err != nil {
			s.serverError(w, "verify local staff account", err)
			return
		}
	}
	previous, err := s.resolveStaffRole(ctx, tx, req.Subject)
	if err != nil {
		s.serverError(w, "read staff role", err)
		return
	}
	if previous == superadminRole {
		fail(w, http.StatusForbidden, "staff_role_protected")
		return
	}
	if previous == *req.Role {
		fail(w, http.StatusConflict, "staff_role_unchanged")
		return
	}

	scope := ""
	if !local {
		scope = s.oidcStaffScope()
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO staff_roles(subject,role,auth_scope) VALUES ($1,$2,$3)
		ON CONFLICT (subject) DO UPDATE SET role=excluded.role,auth_scope=excluded.auth_scope,updated_at=now()`, req.Subject, *req.Role, scope); err != nil {
		s.serverError(w, "save staff role", err)
		return
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM staff_sessions WHERE subject=$1", req.Subject); err != nil {
		s.serverError(w, "revoke staff sessions", err)
		return
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM staff_login_challenges WHERE subject=$1", req.Subject); err != nil {
		s.serverError(w, "revoke staff login challenges", err)
		return
	}
	action, resource := "assign_staff_role", "staff/"+req.Subject+"/role/"+*req.Role
	if *req.Role == "" {
		action, resource = "revoke_staff_role", "staff/"+req.Subject
	}
	if err = audit(ctx, tx, staff.Subject, action, resource, ""); err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.serverError(w, "commit staff role change", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
