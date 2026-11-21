package ops

import "net/http"

func (s *Server) registerEventCash(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/real-events/cash", s.eventWallet(s.eventCashHistory, false))
	mux.HandleFunc("POST /v1/real-events/cash/deposit", s.eventWallet(s.eventCashRequest("deposit"), true))
	mux.HandleFunc("POST /v1/real-events/cash/withdrawal", s.eventWallet(s.eventCashRequest("withdrawal"), true))
	mux.HandleFunc("GET /admin-api/real-events/cash/health", s.staffRequest(s.eventCashHealth, false))
	mux.HandleFunc("GET /admin-api/real-events/cash/withdrawals", s.staffRequest(s.eventCashWithdrawals, false))
	mux.HandleFunc("POST /admin-api/real-events/cash/withdrawals/{id}/{operation}", s.staffRequest(s.eventCashReview, true))
}

func (s *Server) eventCashHistory(w http.ResponseWriter, r *http.Request, user int64) {
	if cursor, ok := eventCursor(w, r); ok {
		result, err := s.realEvents.Requests(r.Context(), user, cursor)
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventCashRequest(kind string) func(http.ResponseWriter, *http.Request, int64) {
	return func(w http.ResponseWriter, r *http.Request, user int64) {
		var input struct {
			Amount string `json:"amount"`
		}
		if readJSON(w, r, &input) {
			result, err := s.realEvents.Request(r.Context(), user, r.Header.Get("Idempotency-Key"), kind, input.Amount)
			s.eventReply(w, result, err)
		}
	}
}

func (s *Server) eventCashHealth(w http.ResponseWriter, r *http.Request, _ Staff) {
	result, err := s.realEvents.Health(r.Context())
	s.eventReply(w, result, err)
}

func (s *Server) eventCashWithdrawals(w http.ResponseWriter, r *http.Request, staff Staff) {
	if cursor, ok := eventCursor(w, r); ok {
		result, err := s.realEvents.Requests(r.Context(), 0, cursor)
		if staff.Role != "approver" && staff.Role != superadminRole {
			for i := range result.Items {
				result.Items[i].Action = nil
			}
		}
		s.eventReply(w, result, err)
	}
}

func (s *Server) eventCashReview(w http.ResponseWriter, r *http.Request, staff Staff) {
	operation := r.PathValue("operation")
	allowed := staff.Role == superadminRole ||
		(operation == "prepare" && staff.Role == "operator") ||
		((operation == "approve" || operation == "reject") && staff.Role == "approver")
	if !allowed {
		fail(w, http.StatusForbidden, "event_cash_permission_required")
		return
	}
	id, err := parseID(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_event_cash_review")
		return
	}
	if !readJSON(w, r, &struct{}{}) {
		return
	}
	result, err := s.realEvents.Review(r.Context(), id, staff.Subject, operation)
	s.eventReply(w, result, err)
}
