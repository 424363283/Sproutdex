package ops

import (
	"context"
	"database/sql"
	"net/http"
	"strconv"
	"strings"

	"vector-perps/backend/internal/events"
)

func (s *Server) eventRiskSettings(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.eventEngine(r).RiskPolicy(r.Context())
	s.eventReply(w, result, err)
}

func (s *Server) eventSaveRiskSettings(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_risk_permission_required")
		return
	}
	var input struct {
		BaseRevision int64 `json:"baseRevision"`
		events.RiskLimits
	}
	if !readJSON(w, r, &input) {
		return
	}
	result, err := s.eventEngine(r).SaveRiskPolicy(r.Context(), input.BaseRevision, input.RiskLimits, func(ctx context.Context, tx *sql.Tx, revision int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "publish_event_risk", "events/risk/settings/"+strconv.FormatInt(revision, 10))
	})
	s.eventReply(w, result, err)
}

func (s *Server) eventRiskFlags(w http.ResponseWriter, r *http.Request, _ Staff) {
	query := r.URL.Query()
	lookup := strings.ToLower(strings.TrimSpace(query.Get("q")))
	status := query.Get("status")
	if (lookup != "" && !addressPattern.MatchString(lookup)) || (status != "" && status != "active" && status != "released") {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	if before, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).RiskFlags(r.Context(), before, lookup, status)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventReleaseRisk(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_risk_permission_required")
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	err = s.eventEngine(r).ReleaseRisk(r.Context(), id, func(ctx context.Context, tx *sql.Tx, id int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "release_event_risk", "events/risk/flags/"+strconv.FormatInt(id, 10))
	})
	if err != nil {
		s.eventReply(w, nil, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) eventRestrictWallet(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_risk_permission_required")
		return
	}
	var input events.WalletRestriction
	if !readJSON(w, r, &input) {
		return
	}
	input.Address = strings.ToLower(strings.TrimSpace(input.Address))
	input.Reason = strings.TrimSpace(input.Reason)
	if !addressPattern.MatchString(input.Address) {
		fail(w, http.StatusBadRequest, "invalid_event_wallet_restriction")
		return
	}
	err := s.eventEngine(r).RestrictWallet(r.Context(), input, func(ctx context.Context, tx *sql.Tx, id int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "restrict_event_wallet", "events/risk/flags/"+strconv.FormatInt(id, 10))
	})
	s.eventRiskMutationReply(w, err)
}

func (s *Server) eventExposureLimits(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.eventEngine(r).ExposureLimits(r.Context())
	s.eventReply(w, result, err)
}

func (s *Server) eventExposureHits(w http.ResponseWriter, r *http.Request, _ Staff) {
	lookup := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	if lookup != "" && !addressPattern.MatchString(lookup) {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	if before, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).ExposureHits(r.Context(), before, lookup)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventSaveExposureLimit(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_risk_permission_required")
		return
	}
	var input events.ExposureLimit
	if !readJSON(w, r, &input) {
		return
	}
	err := s.eventEngine(r).SaveExposureLimit(r.Context(), input, func(ctx context.Context, tx *sql.Tx, id int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "save_event_exposure", "events/risk/exposure/"+strconv.FormatInt(id, 10))
	})
	s.eventRiskMutationReply(w, err)
}

func (s *Server) eventRemoveExposureLimit(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_risk_permission_required")
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	err = s.eventEngine(r).RemoveExposureLimit(r.Context(), id, func(ctx context.Context, tx *sql.Tx, id int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "remove_event_exposure", "events/risk/exposure/"+strconv.FormatInt(id, 10))
	})
	s.eventRiskMutationReply(w, err)
}

func (s *Server) eventRiskMutationReply(w http.ResponseWriter, err error) {
	if err != nil {
		s.eventReply(w, nil, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
