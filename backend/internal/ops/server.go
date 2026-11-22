package ops

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"vector-perps/backend/internal/events"
)

//go:embed schema.sql
var schema string

type Server struct {
	db            *sql.DB
	tradeOrigin   *url.URL
	adminOrigin   *url.URL
	partnerOrigin *url.URL
	partnerStaff  map[string]bool
	internalToken string
	oidc          *oidcClient
	localAuth     *staffLocalAuth
	notices       noticeHub
	log           *slog.Logger
	events        *events.Service
	realEvents    *events.Cash
}

type Config struct {
	TradeOrigin       string
	AdminOrigin       string
	PartnerOrigin     string
	PartnerStaff      []string
	AllowLoopbackHTTP bool
	InternalToken     string
	OIDC              OIDCConfig
	StaffAuthKey      string
	Logger            *slog.Logger
	EventsSimulation  bool
	RealEvents        *events.Cash
}

func New(ctx context.Context, db *sql.DB, cfg Config) (*Server, error) {
	trade, err := parseOrigin(cfg.TradeOrigin, cfg.AllowLoopbackHTTP)
	if err != nil {
		return nil, errors.New("SPROUT_OPS_TRADE_ORIGIN must be a valid HTTPS origin or explicitly enabled loopback HTTP")
	}
	admin, err := parseOrigin(cfg.AdminOrigin, cfg.AllowLoopbackHTTP)
	if err != nil || admin.String() == trade.String() {
		return nil, errors.New("SPROUT_OPS_ADMIN_ORIGIN must be distinct from the trading origin")
	}
	var partner *url.URL
	if cfg.PartnerOrigin != "" {
		partner, err = parseOrigin(cfg.PartnerOrigin, cfg.AllowLoopbackHTTP)
		if err != nil || partner.Host == trade.Host || partner.Host == admin.Host {
			return nil, errors.New("SPROUT_PARTNERS_ORIGIN must be distinct from the trading and admin origins")
		}
	}
	if len(cfg.InternalToken) < 32 {
		return nil, errors.New("SPROUT_OPS_INTERNAL_TOKEN must contain at least 32 characters")
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	client, err := newOIDC(ctx, cfg.OIDC, admin)
	if err != nil {
		return nil, err
	}
	localAuth, err := newStaffLocalAuth(cfg.StaffAuthKey)
	if err != nil {
		return nil, err
	}
	server := &Server{db: db, tradeOrigin: trade, adminOrigin: admin, partnerOrigin: partner, internalToken: cfg.InternalToken,
		realEvents: cfg.RealEvents, oidc: client, localAuth: localAuth, log: logger, notices: noticeHub{clients: make(map[*noticeSubscription]struct{})}}
	server.partnerStaff = make(map[string]bool, len(cfg.PartnerStaff))
	for _, subject := range cfg.PartnerStaff {
		if subject = strings.TrimSpace(subject); subject != "" {
			server.partnerStaff[subject] = true
		}
	}
	if cfg.EventsSimulation {
		server.events = events.New(db)
	}
	return server, nil
}

func Migrate(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(1919202868)"); err != nil {
		return err
	}
	var cash bool
	if err := tx.QueryRowContext(ctx, "SELECT to_regclass('event_custody') IS NOT NULL").Scan(&cash); err != nil {
		return err
	}
	if cash {
		return errors.New("ops cannot migrate the event custody schema")
	}
	if _, err := tx.ExecContext(ctx, schema); err != nil {
		return err
	}
	if err := events.Migrate(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func parseOrigin(value string, allowLoopback bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSuffix(value, "/"))
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("invalid origin")
	}
	host := u.Hostname()
	if u.Scheme == "https" || (allowLoopback && u.Scheme == "http" && (host == "127.0.0.1" || host == "::1" || host == "localhost")) {
		return u, nil
	}
	return nil, errors.New("HTTPS is required")
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := s.db.PingContext(ctx); err != nil {
			fail(w, http.StatusServiceUnavailable, "database_unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ready": true})
	})

	mux.HandleFunc("POST /v1/session/challenge", s.tradeRequest(s.walletChallenge, true))
	mux.HandleFunc("POST /v1/session/verify", s.tradeRequest(s.verifyWallet, true))
	mux.HandleFunc("GET /v1/session", s.tradeRequest(s.walletInfo, false))
	mux.HandleFunc("POST /v1/session/logout", s.tradeRequest(s.walletLogout, true))
	mux.HandleFunc("POST /v1/funding/transfers", s.tradeRequest(s.registerTransfer, true))
	mux.HandleFunc("GET /v1/funding/transfers", s.tradeRequest(s.walletTransfers, false))
	mux.HandleFunc("GET /internal/trading-config", s.publishedConfig)
	mux.HandleFunc("GET /v1/announcements", s.tradeRequest(s.publicAnnouncements, false))
	mux.HandleFunc("GET /v1/announcements/{id}", s.tradeRequest(s.publicAnnouncement, false))
	mux.HandleFunc("GET /v1/announcements/stream", s.tradeRequest(s.announcementStream, false))
	mux.HandleFunc("GET /v1/inbox", s.tradeRequest(s.inboxHistory, false))
	mux.HandleFunc("GET /v1/inbox/stream", s.tradeRequest(s.inboxStream, false))

	mux.HandleFunc("GET /admin-api/login", s.adminRequest(s.staffLogin))
	mux.HandleFunc("GET /admin-api/auth-methods", s.adminRequest(s.staffAuthMethods))
	mux.HandleFunc("POST /admin-api/login", s.adminMutation(s.staffPasswordLogin))
	mux.HandleFunc("POST /admin-api/login/password", s.adminMutation(s.startStaffPasswordLogin))
	mux.HandleFunc("POST /admin-api/login/totp", s.adminMutation(s.verifyStaffLoginCode))
	mux.HandleFunc("POST /admin-api/enroll/start", s.adminMutation(s.startStaffEnrollment))
	mux.HandleFunc("POST /admin-api/enroll/finish", s.adminMutation(s.finishStaffEnrollment))
	mux.HandleFunc("GET /admin-api/callback", s.adminRequest(s.staffCallback))
	mux.HandleFunc("GET /admin-api/session", s.staffRequest(s.staffInfo, false))
	mux.HandleFunc("POST /admin-api/logout", s.staffRequest(s.staffLogout, true))
	mux.HandleFunc("GET /admin-api/staff", s.staffRequest(s.listStaff, false))
	mux.HandleFunc("POST /admin-api/staff/role", s.staffRequest(s.changeStaffRole, true))
	mux.HandleFunc("POST /admin-api/staff/invitations", s.staffRequest(s.inviteStaff, true))
	mux.HandleFunc("GET /admin-api/users", s.staffRequest(s.listUsers, false))
	mux.HandleFunc("GET /admin-api/transfers", s.staffRequest(s.listTransfers, false))
	mux.HandleFunc("GET /admin-api/funding-stats", s.staffRequest(s.fundingStats, false))
	mux.HandleFunc("GET /admin-api/transfers/{id}", s.staffRequest(s.getTransfer, false))
	mux.HandleFunc("POST /admin-api/transfers/{id}/notes", s.staffRequest(s.addTransferNote, true))
	mux.HandleFunc("GET /admin-api/config", s.staffRequest(s.listConfig, false))
	mux.HandleFunc("POST /admin-api/config", s.staffRequest(s.newDraft, true))
	mux.HandleFunc("POST /admin-api/config/{id}/publish", s.staffRequest(s.publishDraft, true))
	mux.HandleFunc("POST /admin-api/config/pause", s.staffRequest(s.pauseDeposits, true))
	mux.HandleFunc("GET /admin-api/audit", s.staffRequest(s.listAudit, false))
	mux.HandleFunc("GET /admin-api/announcements", s.staffRequest(s.listAnnouncements, false))
	mux.HandleFunc("POST /admin-api/announcements", s.staffRequest(s.createAnnouncement, true))
	mux.HandleFunc("PATCH /admin-api/announcements/{id}", s.staffRequest(s.editAnnouncement, true))
	mux.HandleFunc("POST /admin-api/announcements/{id}/publish", s.staffRequest(s.publishAnnouncement, true))
	mux.HandleFunc("POST /admin-api/announcements/{id}/withdraw", s.staffRequest(s.withdrawAnnouncement, true))
	mux.HandleFunc("GET /admin-api/inbox", s.staffRequest(s.listSentMessages, false))
	mux.HandleFunc("POST /admin-api/inbox", s.staffRequest(s.sendInboxMessage, true))
	if s.events != nil {
		s.registerEvents(mux, "events")
	}
	if s.realEvents != nil {
		s.registerEvents(mux, "real-events")
		s.registerEventCash(mux)
	}
	if s.partnerOrigin != nil {
		s.registerPartnerSite(mux)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.Method == http.MethodGet && (r.URL.Path == "/v1/announcements/stream" || r.URL.Path == "/v1/inbox/stream") {
			mux.ServeHTTP(w, r)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 16*time.Second)
		defer cancel()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Server) tradeRequest(next http.HandlerFunc, mutation bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.tradeOrigin.Host || (mutation && r.Header.Get("Origin") != s.tradeOrigin.String()) {
			fail(w, http.StatusForbidden, "origin_mismatch")
			return
		}
		next(w, r)
	}
}

func (s *Server) adminRequest(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.adminOrigin.Host {
			fail(w, http.StatusNotFound, "not_found")
			return
		}
		next(w, r)
	}
}

func (s *Server) adminMutation(next http.HandlerFunc) http.HandlerFunc {
	return s.adminRequest(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != s.adminOrigin.String() {
			fail(w, http.StatusForbidden, "origin_mismatch")
			return
		}
		next(w, r)
	})
}

func (s *Server) staffRequest(next func(http.ResponseWriter, *http.Request, Staff), mutation bool) http.HandlerFunc {
	return s.adminRequest(func(w http.ResponseWriter, r *http.Request) {
		staff, ok := s.staffSession(w, r)
		if !ok {
			return
		}
		if mutation && (r.Header.Get("Origin") != s.adminOrigin.String() || !secureEqual(r.Header.Get("X-CSRF-Token"), staff.CSRFToken)) {
			fail(w, http.StatusForbidden, "csrf_check_failed")
			return
		}
		next(w, r, staff)
	})
}

func (s *Server) serverError(w http.ResponseWriter, operation string, err error) {
	s.log.Error("ops request failed", "operation", operation, "error", err)
	fail(w, http.StatusServiceUnavailable, "service_unavailable")
}

func fail(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func readJSON(w http.ResponseWriter, r *http.Request, data any) bool {
	if !strings.EqualFold(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]), "application/json") {
		fail(w, http.StatusUnsupportedMediaType, "json_required")
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 12*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(data); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(w, http.StatusBadRequest, "invalid_payload")
		return false
	}
	return true
}

func randomHex(n int) (string, error) {
	data := make([]byte, n)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func secureEqual(x, y string) bool {
	return subtle.ConstantTimeCompare([]byte(x), []byte(y)) == 1
}

func validMode(mode string) bool {
	return mode == "mainnet" || mode == "testnet"
}

var (
	addressPattern = regexp.MustCompile("^0x[0-9a-fA-F]{40}$")
	hashPattern    = regexp.MustCompile("^0x[0-9a-fA-F]{64}$")
	amountPattern  = regexp.MustCompile("^[0-9]{1,25}(\\.[0-9]{1,8})?$")
)

func parseID(value string) (int64, error) {
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || id <= 0 {
		return 0, errors.New("invalid id")
	}
	return id, nil
}

func pageRequest(w http.ResponseWriter, r *http.Request) (cursor int64, limit int, ok bool) {
	cursor, limit = 9223372036854775807, 30
	var err error
	if after := r.URL.Query().Get("cursor"); after != "" {
		cursor, err = parseID(after)
	}
	if err == nil {
		if pageSize := r.URL.Query().Get("limit"); pageSize != "" {
			limit, err = strconv.Atoi(pageSize)
		}
	}
	if err != nil || limit < 1 || limit > 100 {
		fail(w, http.StatusBadRequest, "invalid_pagination")
		return 0, 0, false
	}
	return cursor, limit, true
}

type page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

func paged[T any](items []T, limit int, id func(T) string) page[T] {
	if items == nil {
		items = []T{}
	}
	if len(items) > limit {
		return page[T]{Items: items[:limit], NextCursor: id(items[limit-1])}
	}
	return page[T]{Items: items}
}
