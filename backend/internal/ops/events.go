package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"vector-perps/backend/internal/events"
)

func (s *Server) RunEvents(ctx context.Context) {
	if s.realEvents != nil {
		go s.realEvents.Run(ctx, s.log)
	}
	if s.events != nil {
		s.events.Run(ctx, s.log)
	}
}

func realEventRequest(r *http.Request) bool {
	return strings.HasPrefix(r.URL.Path, "/v1/real-events/") || strings.HasPrefix(r.URL.Path, "/admin-api/real-events/") ||
		strings.HasPrefix(r.URL.Path, "/partner-api/real-events/") || strings.HasPrefix(r.URL.Path, "/partner-api/manage/real-events/")
}

func (s *Server) eventEngine(r *http.Request) *events.Service {
	if realEventRequest(r) {
		return s.realEvents.Engine
	}
	return s.events
}

func eventAudit(r *http.Request, ctx context.Context, tx *sql.Tx, subject, action, resource string) error {
	if realEventRequest(r) {
		return events.CashAudit(ctx, tx, subject, action, resource)
	}
	return audit(ctx, tx, subject, action, resource, "")
}

func (s *Server) registerEvents(mux *http.ServeMux, name string) {
	mux.HandleFunc("GET /v1/"+name+"/markets", s.tradeRequest(s.eventMarkets, false))
	mux.HandleFunc("GET /v1/"+name+"/chart", s.tradeRequest(s.eventChart, false))
	mux.HandleFunc("GET /v1/"+name+"/account", s.eventWallet(s.eventAccount, false))
	mux.HandleFunc("GET /v1/"+name+"/account/summary", s.eventWallet(s.eventAccountSummary, false))
	mux.HandleFunc("GET /v1/"+name+"/settlements", s.eventWallet(s.eventSettlements, false))
	mux.HandleFunc("GET /v1/"+name+"/ledger", s.eventWallet(s.eventLedger, false))
	mux.HandleFunc("GET /v1/"+name+"/orders", s.eventWallet(s.eventOrders, false))
	if name == "events" {
		mux.HandleFunc("POST /v1/events/demo-credit", s.eventWallet(s.eventCredit, true))
	}
	mux.HandleFunc("POST /v1/"+name+"/transfers", s.eventWallet(s.eventTransfer, true))
	mux.HandleFunc("POST /v1/"+name+"/orders", s.eventWallet(s.eventOrder, true))
	mux.HandleFunc("GET /v1/"+name+"/orders/requests/{id}", s.eventWallet(s.eventOrderRequest, false))
	mux.HandleFunc("GET /admin-api/"+name+"/state", s.staffRequest(s.eventAdmin, false))
	mux.HandleFunc("GET /admin-api/"+name+"/orders", s.staffRequest(s.eventAdminOrders, false))
	mux.HandleFunc("GET /admin-api/"+name+"/orders/summary", s.staffRequest(s.eventAdminOrderSummary, false))
	mux.HandleFunc("GET /admin-api/"+name+"/orders/wallets", s.staffRequest(s.eventAdminOrderWallets, false))
	mux.HandleFunc("GET /admin-api/"+name+"/orders/platform-pnl", s.staffRequest(s.eventAdminPlatformPnL, false))
	mux.HandleFunc("POST /admin-api/"+name+"/rules", s.staffRequest(s.eventPublish, true))
	mux.HandleFunc("GET /admin-api/"+name+"/risk/settings", s.staffRequest(s.eventRiskSettings, false))
	mux.HandleFunc("POST /admin-api/"+name+"/risk/settings", s.staffRequest(s.eventSaveRiskSettings, true))
	mux.HandleFunc("GET /admin-api/"+name+"/risk/flags", s.staffRequest(s.eventRiskFlags, false))
	mux.HandleFunc("POST /admin-api/"+name+"/risk/flags/{id}/release", s.staffRequest(s.eventReleaseRisk, true))
	mux.HandleFunc("POST /admin-api/"+name+"/risk/wallets", s.staffRequest(s.eventRestrictWallet, true))
	mux.HandleFunc("GET /admin-api/"+name+"/risk/exposure/hits", s.staffRequest(s.eventExposureHits, false))
	mux.HandleFunc("GET /admin-api/"+name+"/risk/exposure", s.staffRequest(s.eventExposureLimits, false))
	mux.HandleFunc("POST /admin-api/"+name+"/risk/exposure", s.staffRequest(s.eventSaveExposureLimit, true))
	mux.HandleFunc("POST /admin-api/"+name+"/risk/exposure/{id}/remove", s.staffRequest(s.eventRemoveExposureLimit, true))
}

func (s *Server) eventWallet(handler func(http.ResponseWriter, *http.Request, int64), mutation bool) http.HandlerFunc {
	return s.tradeRequest(s.eventWalletIdentity(handler), mutation)
}

func (s *Server) eventWalletIdentity(handler func(http.ResponseWriter, *http.Request, int64)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok := s.walletSession(w, r)
		if !ok {
			return
		}
		if !strings.EqualFold(r.Header.Get("X-Sprout-Wallet"), user.Address) {
			fail(w, http.StatusConflict, "event_wallet_changed")
			return
		}
		var ownerID int64
		var err error
		if realEventRequest(r) {
			if user.Mode != s.realEvents.Network() {
				fail(w, http.StatusForbidden, "event_cash_wrong_network")
				return
			}
			ownerID, err = s.realEvents.WalletID(r.Context(), user.Address)
		} else {
			ownerID, err = s.events.WalletID(r.Context(), user.Address, user.ID)
		}
		if err != nil {
			s.eventReply(w, nil, err)
			return
		}
		handler(w, r, ownerID)
	}
}

func (s *Server) eventReply(w http.ResponseWriter, result any, err error) {
	var problem *events.Problem
	switch {
	case err == nil:
		writeJSON(w, http.StatusOK, result)
	case errors.As(err, &problem):
		fail(w, problem.Status, problem.Code)
	default:
		s.serverError(w, "event contracts", err)
	}
}

func (s *Server) eventMarkets(w http.ResponseWriter, r *http.Request) {
	result, err := s.eventEngine(r).Markets(r.Context())
	if err == nil && realEventRequest(r) {
		health, healthErr := s.realEvents.Health(r.Context())
		s.eventReply(w, struct {
			events.MarketState
			CashNetwork string `json:"cashNetwork"`
			CashReady   bool   `json:"cashReady"`
		}{result, s.realEvents.Network(), health.Healthy}, healthErr)
		return
	}
	s.eventReply(w, result, err)
}

func (s *Server) eventChart(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	seconds, err := strconv.Atoi(query.Get("interval"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_event_chart")
		return
	}
	var until time.Time
	if raw := query.Get("until"); raw != "" {
		until, err = time.Parse(time.RFC3339Nano, raw)
		if err != nil || until.IsZero() {
			fail(w, http.StatusBadRequest, "invalid_event_chart")
			return
		}
	}
	limit := 100
	if raw := query.Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil {
			fail(w, http.StatusBadRequest, "invalid_event_chart")
			return
		}
	}
	bars, err := s.eventEngine(r).Chart(r.Context(), query.Get("symbol"), seconds, until, limit)
	s.eventReply(w, bars, err)
}

func (s *Server) eventAccount(w http.ResponseWriter, r *http.Request, user int64) {
	result, err := s.eventEngine(r).Account(r.Context(), user)
	s.eventReply(w, result, err)
}

func (s *Server) eventAccountSummary(w http.ResponseWriter, r *http.Request, user int64) {
	result, err := s.eventEngine(r).WalletOrderTotals(r.Context(), user)
	s.eventReply(w, result, err)
}

func (s *Server) eventSettlements(w http.ResponseWriter, r *http.Request, user int64) {
	if after, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).WinStreaks(r.Context(), user, after)
		s.eventReply(w, result, err)
	}
}

func eventCursor(w http.ResponseWriter, r *http.Request) (int64, bool) {
	raw := r.URL.Query().Get("cursor")
	if raw == "" {
		return 0, true
	}
	cursor, err := parseID(raw)
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_pagination")
		return 0, false
	}
	return cursor, true
}

func (s *Server) eventLedger(w http.ResponseWriter, r *http.Request, user int64) {
	if before, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).Ledger(r.Context(), user, before)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventOrders(w http.ResponseWriter, r *http.Request, user int64) {
	status, ok := eventOrderStatus(w, r)
	if !ok {
		return
	}
	if before, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).Orders(r.Context(), user, before, "", status)
		s.eventReply(w, result, err)
	}
}

func eventOrderStatus(w http.ResponseWriter, r *http.Request) (string, bool) {
	status := r.URL.Query().Get("status")
	if status != "" && status != "open" && status != "closed" {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return "", false
	}
	return status, true
}

func (s *Server) eventCredit(w http.ResponseWriter, r *http.Request, user int64) {
	if !readJSON(w, r, &struct{}{}) {
		return
	}
	result, err := s.eventEngine(r).Credit(r.Context(), user, r.Header.Get("Idempotency-Key"))
	s.eventReply(w, result, err)
}

func (s *Server) eventTransfer(w http.ResponseWriter, r *http.Request, user int64) {
	var request struct {
		Direction string `json:"direction"`
		Amount    string `json:"amount"`
	}
	if readJSON(w, r, &request) {
		result, err := s.eventEngine(r).Transfer(r.Context(), user, r.Header.Get("Idempotency-Key"), request.Direction, request.Amount)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventOrder(w http.ResponseWriter, r *http.Request, user int64) {
	var request events.Intent
	if readJSON(w, r, &request) {
		result, err := s.eventEngine(r).SubmitOrder(r.Context(), user, r.Header.Get("Idempotency-Key"), request)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventOrderRequest(w http.ResponseWriter, r *http.Request, user int64) {
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	result, err := s.eventEngine(r).OrderRequest(r.Context(), user, id)
	s.eventReply(w, result, err)
}

func (s *Server) eventAdmin(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.eventEngine(r).Admin(r.Context())
	s.eventReply(w, result, err)
}

var eventReportZone = time.FixedZone("UTC+8", 8*60*60)

func eventOrderRange(period, date string, now time.Time) (time.Time, time.Time, bool) {
	if period == "" {
		return time.Time{}, time.Time{}, date == ""
	}
	anchor := now.In(eventReportZone)
	if date != "" {
		parsed, err := time.ParseInLocation(time.DateOnly, date, eventReportZone)
		if err != nil || parsed.Year() < 1 {
			return time.Time{}, time.Time{}, false
		}
		anchor = parsed
	}
	start := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, eventReportZone)
	switch period {
	case "day":
		return start, start.AddDate(0, 0, 1), true
	case "week":
		daysSinceMonday := (int(start.Weekday()) + 6) % 7
		start = start.AddDate(0, 0, -daysSinceMonday)
		return start, start.AddDate(0, 0, 7), true
	case "month":
		start = start.AddDate(0, 0, 1-start.Day())
		return start, start.AddDate(0, 1, 0), true
	default:
		return time.Time{}, time.Time{}, false
	}
}

func eventAdminOrderFilter(w http.ResponseWriter, r *http.Request) (events.OrderFilter, bool) {
	status, ok := eventOrderStatus(w, r)
	if !ok {
		return events.OrderFilter{}, false
	}
	query := r.URL.Query()
	lookup := strings.ToLower(strings.TrimSpace(query.Get("q")))
	if lookup != "" && !addressPattern.MatchString(lookup) {
		id, err := parseID(lookup)
		if err != nil {
			fail(w, http.StatusBadRequest, "invalid_filter")
			return events.OrderFilter{}, false
		}
		lookup = strconv.FormatInt(id, 10)
	}
	from, until, ok := eventOrderRange(query.Get("period"), query.Get("date"), time.Now())
	if !ok {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return events.OrderFilter{}, false
	}
	return events.OrderFilter{Lookup: lookup, Status: status, From: from, Until: until}, true
}

func (s *Server) eventAdminOrders(w http.ResponseWriter, r *http.Request, _ Staff) {
	filter, ok := eventAdminOrderFilter(w, r)
	if !ok {
		return
	}
	if before, ok := eventCursor(w, r); ok {
		result, err := s.eventEngine(r).FilteredOrders(r.Context(), 0, before, filter)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventAdminOrderSummary(w http.ResponseWriter, r *http.Request, _ Staff) {
	if filter, ok := eventAdminOrderFilter(w, r); ok {
		result, err := s.eventEngine(r).OrderSummary(r.Context(), filter)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventAdminOrderWallets(w http.ResponseWriter, r *http.Request, _ Staff) {
	filter, ok := eventAdminOrderFilter(w, r)
	if !ok {
		return
	}
	after := strings.ToLower(r.URL.Query().Get("cursor"))
	if after != "" && !addressPattern.MatchString(after) {
		fail(w, http.StatusBadRequest, "invalid_pagination")
		return
	}
	result, err := s.eventEngine(r).OrderWalletTotals(r.Context(), filter, after)
	s.eventReply(w, result, err)
}

func (s *Server) eventAdminPlatformPnL(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.eventEngine(r).PlatformPnL(r.Context(), time.Now().In(eventReportZone))
	s.eventReply(w, result, err)
}

func (s *Server) eventPublish(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageEventRules(staff) {
		fail(w, http.StatusForbidden, "event_rules_permission_required")
		return
	}
	var request struct {
		BaseRevision int64 `json:"baseRevision"`
		events.Rules
	}
	if !readJSON(w, r, &request) {
		return
	}
	result, err := s.eventEngine(r).Publish(r.Context(), request.BaseRevision, request.Rules, func(ctx context.Context, tx *sql.Tx, revision int64) error {
		return eventAudit(r, ctx, tx, staff.Subject, "publish_event_rules", "events/"+strconv.FormatInt(revision, 10))
	})
	s.eventReply(w, result, err)
}

func canManageEventRules(staff Staff) bool {
	return staff.Role == "operator" || staff.Role == "approver" || staff.Role == superadminRole
}
