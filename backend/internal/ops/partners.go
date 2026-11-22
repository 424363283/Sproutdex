package ops

import (
	"context"
	"database/sql"
	"net/http"
	"strconv"
	"strings"

	"vector-perps/backend/internal/events"
)

func isPartnerRequest(r *http.Request) bool {
	return strings.HasPrefix(r.URL.Path, "/partner-api/")
}

func (s *Server) partnerRequest(next http.HandlerFunc, mutation bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.partnerOrigin.Host || (mutation && r.Header.Get("Origin") != s.partnerOrigin.String()) {
			fail(w, http.StatusForbidden, "origin_mismatch")
			return
		}
		next(w, r)
	}
}

func (s *Server) canManagePartners(subject, role string) bool {
	return strings.HasPrefix(subject, localStaffPrefix) && (role == superadminRole ||
		(s.partnerStaff[subject] && (role == "operator" || role == "approver")))
}

func (s *Server) partnerStaffRequest(next func(http.ResponseWriter, *http.Request, Staff), mutation bool) http.HandlerFunc {
	return s.partnerRequest(func(w http.ResponseWriter, r *http.Request) {
		staff, ok := s.staffSession(w, r)
		if !ok {
			return
		}
		if mutation && !secureEqual(r.Header.Get("X-CSRF-Token"), staff.CSRFToken) {
			fail(w, http.StatusForbidden, "csrf_check_failed")
			return
		}
		next(w, r, staff)
	}, mutation)
}

func (s *Server) registerPartnerSite(mux *http.ServeMux) {
	mux.HandleFunc("GET /partner-api/config", s.partnerRequest(s.partnerConfiguration, false))
	mux.HandleFunc("GET /partner-api/session", s.partnerRequest(s.walletInfo, false))
	mux.HandleFunc("POST /partner-api/session/challenge", s.partnerRequest(s.walletChallenge, true))
	mux.HandleFunc("POST /partner-api/session/verify", s.partnerRequest(s.verifyWallet, true))
	mux.HandleFunc("POST /partner-api/session/logout", s.partnerRequest(s.walletLogout, true))
	mux.HandleFunc("POST /partner-api/manage/login", s.partnerRequest(s.staffPasswordLogin, true))
	mux.HandleFunc("GET /partner-api/manage/session", s.partnerStaffRequest(s.staffInfo, false))
	mux.HandleFunc("POST /partner-api/manage/logout", s.partnerStaffRequest(s.staffLogout, true))
	if s.events != nil {
		s.registerPartners(mux, "events")
	}
	if s.realEvents != nil {
		s.registerPartners(mux, "real-events")
	}
}

func (s *Server) partnerConfiguration(w http.ResponseWriter, r *http.Request) {
	trade := s.tradeOrigin.String() + "/events"
	switch {
	case s.realEvents != nil:
		writeJSON(w, http.StatusOK, map[string]string{"namespace": "real-events", "network": s.realEvents.Network(), "tradeUrl": trade})
	case s.events != nil:
		writeJSON(w, http.StatusOK, map[string]string{"namespace": "events", "tradeUrl": trade})
	default:
		fail(w, http.StatusServiceUnavailable, "partners_unavailable")
	}
}

func (s *Server) registerPartners(mux *http.ServeMux, name string) {
	prefix := "/partner-api/" + name + "/partners"
	mux.HandleFunc("GET "+prefix, s.partnerRequest(s.eventWalletIdentity(s.partnerState), false))
	mux.HandleFunc("POST "+prefix+"/apply", s.partnerRequest(s.eventWalletIdentity(s.partnerApply), true))
	mux.HandleFunc("POST "+prefix+"/bind", s.partnerRequest(s.eventWalletIdentity(s.partnerBind), true))
	admin := "/partner-api/manage/" + name + "/partners"
	mux.HandleFunc("GET "+admin, s.partnerStaffRequest(s.partnerAdmin, false))
	mux.HandleFunc("POST "+admin+"/policy", s.partnerStaffRequest(s.partnerSavePolicy, true))
	mux.HandleFunc("POST "+admin+"/{id}/review", s.partnerStaffRequest(s.partnerReview, true))
	if name == "events" {
		mux.HandleFunc("POST "+admin+"/fund-demo", s.partnerStaffRequest(s.partnerFundDemo, true))
	}
}

func (s *Server) partnerState(w http.ResponseWriter, r *http.Request, user int64) {
	state, err := s.eventEngine(r).PartnerState(r.Context(), user)
	s.eventReply(w, state, err)
}

func (s *Server) partnerApply(w http.ResponseWriter, r *http.Request, user int64) {
	var input struct {
		Sponsor string `json:"sponsor"`
	}
	if readJSON(w, r, &input) {
		err := s.eventEngine(r).ApplyPartner(r.Context(), user, input.Sponsor)
		s.eventReply(w, map[string]bool{"ok": true}, err)
	}
}

func (s *Server) partnerBind(w http.ResponseWriter, r *http.Request, user int64) {
	var input struct {
		Code string `json:"code"`
	}
	if readJSON(w, r, &input) {
		err := s.eventEngine(r).BindPartnerReferral(r.Context(), user, input.Code)
		s.eventReply(w, map[string]bool{"ok": true}, err)
	}
}

func (s *Server) partnerAdmin(w http.ResponseWriter, r *http.Request, _ Staff) {
	cursor, ok := eventCursor(w, r)
	if !ok {
		return
	}
	state, err := s.eventEngine(r).PartnerAdmin(r.Context(), cursor)
	s.eventReply(w, state, err)
}

func (s *Server) partnerSavePolicy(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != "approver" && staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "partner_approval_required")
		return
	}
	var policy events.PartnerPolicy
	if readJSON(w, r, &policy) {
		err := s.eventEngine(r).SavePartnerPolicy(r.Context(), policy, func(ctx context.Context, tx *sql.Tx, revision int64) error {
			return eventAudit(r, ctx, tx, staff.Subject, "publish_partner_policy", strconv.FormatInt(revision, 10))
		})
		s.eventReply(w, map[string]bool{"ok": true}, err)
	}
}

func (s *Server) partnerReview(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != "approver" && staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "partner_approval_required")
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_partner_review")
		return
	}
	var input struct {
		Action string `json:"action"`
	}
	if readJSON(w, r, &input) {
		err := s.eventEngine(r).ReviewPartner(r.Context(), id, input.Action, func(ctx context.Context, tx *sql.Tx, _ int64) error {
			return eventAudit(r, ctx, tx, staff.Subject, "review_partner", r.PathValue("id")+"/"+input.Action)
		})
		s.eventReply(w, map[string]bool{"ok": true}, err)
	}
}

func (s *Server) partnerFundDemo(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != "approver" && staff.Role != superadminRole {
		fail(w, http.StatusForbidden, "partner_approval_required")
		return
	}
	var input struct {
		Amount string `json:"amount"`
		Key    string `json:"key"`
	}
	if readJSON(w, r, &input) {
		err := s.eventEngine(r).FundDemoPartners(r.Context(), input.Amount, input.Key, func(ctx context.Context, tx *sql.Tx, journal int64) error {
			return eventAudit(r, ctx, tx, staff.Subject, "fund_demo_partners", strconv.FormatInt(journal, 10))
		})
		s.eventReply(w, map[string]bool{"ok": true}, err)
	}
}
