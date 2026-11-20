package ops

import (
	"context"
	"net/http"
	"testing"
)

func TestStaffRoleAdministration(t *testing.T) {
	db := testDB(t)
	s, err := New(context.Background(), db, Config{
		TradeOrigin: tradeURL, AdminOrigin: adminURL, InternalToken: secret, AllowLoopbackHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	s.oidc = &oidcClient{roles: map[string]string{}}
	root := testStaff(t, s, "root-oidc", superadminRole)
	otherRoot := testStaff(t, s, "other-root-oidc", superadminRole)
	worker := testStaff(t, s, "worker-oidc", "support")
	h := s.Handler()
	const staffPath = adminURL + "/admin-api/staff"
	const rolePath = staffPath + "/role"
	const sessionPath = adminURL + "/admin-api/session"

	request(t, h, http.MethodGet, staffPath, nil, worker, http.StatusForbidden)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": "operator"}, worker, http.StatusForbidden)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "root-oidc", "role": "support"}, root, http.StatusForbidden)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "other-root-oidc", "role": ""}, root, http.StatusForbidden)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": "superadmin"}, root, http.StatusBadRequest)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc"}, root, http.StatusBadRequest)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "unknown-oidc", "role": "support"}, root, http.StatusNotFound)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "local:missing", "role": "support"}, root, http.StatusNotFound)
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": "support"}, root, http.StatusConflict)
	badCSRF := root
	badCSRF.csrf = "invalid"
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": "operator"}, badCSRF, http.StatusForbidden)

	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": "operator"}, root, http.StatusNoContent)
	request(t, h, http.MethodGet, sessionPath, nil, worker, http.StatusUnauthorized)
	newWorker := testStaff(t, s, "worker-oidc", "support")
	staff := parseData[Staff](t, request(t, h, http.MethodGet, sessionPath, nil, newWorker, http.StatusOK))
	if staff.Role != "operator" {
		t.Fatalf("session role = %q, want operator", staff.Role)
	}
	request(t, h, http.MethodPost, rolePath, map[string]string{"subject": "worker-oidc", "role": ""}, otherRoot, http.StatusNoContent)
	request(t, h, http.MethodGet, sessionPath, nil, newWorker, http.StatusUnauthorized)
	if role, err := s.staffRole(context.Background(), "worker-oidc"); err != nil || role != "" {
		t.Fatalf("expected explicit revoke to override OIDC role, received %q, %v", role, err)
	}
	list := parseData[struct{ Items []staffRoleEntry }](t, request(t, h, http.MethodGet, staffPath, nil, root, http.StatusOK))
	if len(list.Items) != 3 {
		t.Fatalf("expected two roots and one revoked staff account, received %+v", list.Items)
	}
	if role := list.Items[2]; role.Subject != "worker-oidc" || role.Role != "" || role.Source != "oidc" || role.UpdatedAt == nil {
		t.Fatalf("expected explicit revoked role entry, received %+v", role)
	}
	previousScope := s.oidc.scope
	s.oidc.scope = "another-provider-client"
	if role, err := s.staffRole(context.Background(), "worker-oidc"); err != nil || role != "support" {
		t.Fatalf("expected a new OIDC scope to use only its static role, received %q, %v", role, err)
	}
	s.oidc.scope = previousScope
	var auditCount int
	if err := db.QueryRow(`SELECT count(*) FROM audit_events WHERE
		(subject='root-oidc' AND action='assign_staff_role' AND resource='staff/worker-oidc/role/operator') OR
		(subject='other-root-oidc' AND action='revoke_staff_role' AND resource='staff/worker-oidc')`).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("expected two audit events, received %d, %v", auditCount, err)
	}
}
