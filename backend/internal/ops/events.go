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

func (s *Server) RunEvents(ctx context.Context) { s.events.Run(ctx, s.log) }

func (s *Server) registerEvents(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/events/markets", s.tradeRequest(s.eventMarkets, false))
	mux.HandleFunc("GET /v1/events/chart", s.tradeRequest(s.eventChart, false))
	mux.HandleFunc("GET /v1/events/account", s.eventWallet(s.eventAccount, false))
	mux.HandleFunc("GET /v1/events/ledger", s.eventWallet(s.eventLedger, false))
	mux.HandleFunc("GET /v1/events/orders", s.eventWallet(s.eventOrders, false))
	mux.HandleFunc("POST /v1/events/demo-credit", s.eventWallet(s.eventCredit, true))
	mux.HandleFunc("POST /v1/events/transfers", s.eventWallet(s.eventTransfer, true))
	mux.HandleFunc("POST /v1/events/orders", s.eventWallet(s.eventOrder, true))
	mux.HandleFunc("GET /admin-api/events/state", s.staffRequest(s.eventAdmin, false))
	mux.HandleFunc("GET /admin-api/events/orders", s.staffRequest(s.eventAdminOrders, false))
	mux.HandleFunc("POST /admin-api/events/rules", s.staffRequest(s.eventPublish, true))
}

func (s *Server) eventWallet(handler func(http.ResponseWriter, *http.Request, int64), mutation bool) http.HandlerFunc {
	return s.tradeRequest(func(w http.ResponseWriter, r *http.Request) {
		user, ok := s.walletSession(w, r)
		if !ok {
			return
		}
		if !strings.EqualFold(r.Header.Get("X-Sprout-Wallet"), user.Address) {
			fail(w, http.StatusConflict, "event_wallet_changed")
			return
		}
		ownerID, err := s.events.WalletID(r.Context(), user.Address, user.ID)
		if err != nil {
			s.serverError(w, "load event wallet", err)
			return
		}
		handler(w, r, ownerID)
	}, mutation)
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
	result, err := s.events.Markets(r.Context())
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
	bars, err := s.events.Chart(r.Context(), query.Get("symbol"), seconds, until, limit)
	s.eventReply(w, bars, err)
}

func (s *Server) eventAccount(w http.ResponseWriter, r *http.Request, user int64) {
	result, err := s.events.Account(r.Context(), user)
	s.eventReply(w, result, err)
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
		result, err := s.events.Ledger(r.Context(), user, before)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventOrders(w http.ResponseWriter, r *http.Request, user int64) {
	s.readEventOrders(w, r, user, "")
}

func (s *Server) readEventOrders(w http.ResponseWriter, r *http.Request, user int64, lookup string) {
	status := r.URL.Query().Get("status")
	if status != "" && status != "open" && status != "closed" {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	if before, ok := eventCursor(w, r); ok {
		result, err := s.events.Orders(r.Context(), user, before, lookup, status)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventCredit(w http.ResponseWriter, r *http.Request, user int64) {
	if !readJSON(w, r, &struct{}{}) {
		return
	}
	result, err := s.events.Credit(r.Context(), user, r.Header.Get("Idempotency-Key"))
	s.eventReply(w, result, err)
}

func (s *Server) eventTransfer(w http.ResponseWriter, r *http.Request, user int64) {
	var request struct {
		Direction string `json:"direction"`
		Amount    string `json:"amount"`
	}
	if readJSON(w, r, &request) {
		result, err := s.events.Transfer(r.Context(), user, r.Header.Get("Idempotency-Key"), request.Direction, request.Amount)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventOrder(w http.ResponseWriter, r *http.Request, user int64) {
	var request events.Intent
	if readJSON(w, r, &request) {
		result, err := s.events.Order(r.Context(), user, r.Header.Get("Idempotency-Key"), request)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventAdmin(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.events.Admin(r.Context())
	s.eventReply(w, result, err)
}

func (s *Server) eventAdminOrders(w http.ResponseWriter, r *http.Request, _ Staff) {
	lookup := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	if lookup != "" && !addressPattern.MatchString(lookup) {
		id, err := parseID(lookup)
		if err != nil {
			fail(w, http.StatusBadRequest, "invalid_filter")
			return
		}
		lookup = strconv.FormatInt(id, 10)
	}
	s.readEventOrders(w, r, 0, lookup)
}

func (s *Server) eventPublish(w http.ResponseWriter, r *http.Request, staff Staff) {
	if staff.Role != "operator" && staff.Role != "approver" && staff.Role != superadminRole {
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
	result, err := s.events.Publish(r.Context(), request.BaseRevision, request.Rules, func(ctx context.Context, tx *sql.Tx, revision int64) error {
		return audit(ctx, tx, staff.Subject, "publish_event_rules", "events/"+strconv.FormatInt(revision, 10), "")
	})
	s.eventReply(w, result, err)
}
