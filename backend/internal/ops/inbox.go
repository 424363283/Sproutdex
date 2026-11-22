package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

var noticeRequestKey = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,64}$`)

type inboxMessage struct {
	ID     string    `json:"id"`
	Title  string    `json:"title"`
	Body   string    `json:"body"`
	SentAt time.Time `json:"sentAt"`
}

type sentMessage struct {
	inboxMessage
	Mode      string `json:"mode"`
	Audience  string `json:"audience"`
	Address   string `json:"address,omitempty"`
	CreatedBy string `json:"createdBy"`
}

type inboxInput struct {
	Mode       string `json:"mode"`
	Audience   string `json:"audience"`
	Address    string `json:"address"`
	Title      string `json:"title"`
	Body       string `json:"body"`
	RequestKey string `json:"requestKey"`
}

const sentFields = `m.id::text,m.title,m.body,m.sent_at,m.mode,
	CASE WHEN m.target_user_id IS NULL THEN 'all' ELSE 'wallet' END,coalesce(u.address,''),m.created_by`
const sentQuery = `SELECT ` + sentFields + ` FROM inbox_messages m LEFT JOIN wallet_users u ON u.id=m.target_user_id`

func scanSentMessage(row scanner) (sentMessage, error) {
	var item sentMessage
	err := row.Scan(&item.ID, &item.Title, &item.Body, &item.SentAt, &item.Mode, &item.Audience, &item.Address, &item.CreatedBy)
	return item, err
}

func scanInboxMessage(row scanner) (inboxMessage, error) {
	var item inboxMessage
	err := row.Scan(&item.ID, &item.Title, &item.Body, &item.SentAt)
	return item, err
}

func (s *Server) listSentMessages(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageNotices(w, staff) {
		return
	}
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	mode, audience := r.URL.Query().Get("mode"), r.URL.Query().Get("audience")
	address := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	if (mode != "" && !validMode(mode)) || (audience != "" && audience != "all" && audience != "wallet") || len(address) > 42 {
		fail(w, http.StatusBadRequest, "invalid_filter")
		return
	}
	items, err := readNoticePage(r.Context(), s.db, limit, scanSentMessage, sentQuery+`
		WHERE m.id<$1 AND ($2='' OR m.mode=$2)
		AND ($3='' OR ($3='all')=(m.target_user_id IS NULL))
		AND ($4='' OR strpos(u.address,$4)>0)
		ORDER BY m.id DESC LIMIT $5`, cursor, mode, audience, address, limit+1)
	if err != nil {
		s.noticeError(w, "list sent messages", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(item sentMessage) string { return item.ID }))
}

func (s *Server) sendInboxMessage(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageNotices(w, staff) {
		return
	}
	var input inboxInput
	if !readJSON(w, r, &input) {
		return
	}
	input.Title, input.Body = strings.TrimSpace(input.Title), strings.TrimSpace(input.Body)
	input.Address = strings.ToLower(strings.TrimSpace(input.Address))
	validAudience := (input.Audience == "all" && input.Address == "") ||
		(input.Audience == "wallet" && addressPattern.MatchString(input.Address))
	if !validMode(input.Mode) || !validNoticeText(input.Title, input.Body) || !validAudience || !noticeRequestKey.MatchString(input.RequestKey) {
		fail(w, http.StatusBadRequest, "invalid_notice")
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.noticeError(w, "begin inbox send", err)
		return
	}
	defer tx.Rollback()
	if err := lockNoticeEvents(ctx, tx); err != nil {
		s.noticeError(w, "lock inbox events", err)
		return
	}
	item, err := scanSentMessage(tx.QueryRowContext(ctx, sentQuery+` WHERE m.created_by=$1 AND m.request_key=$2`, staff.Subject, input.RequestKey))
	if err == nil {
		if item.Mode != input.Mode || item.Audience != input.Audience || item.Address != input.Address ||
			item.Title != input.Title || item.Body != input.Body {
			fail(w, http.StatusConflict, "notice_request_conflict")
			return
		}
		writeJSON(w, http.StatusOK, item)
		return
	}
	if !errors.Is(err, sql.ErrNoRows) {
		s.noticeError(w, "read inbox send request", err)
		return
	}
	var target sql.NullInt64
	if input.Audience == "wallet" {
		err = tx.QueryRowContext(ctx, `SELECT id FROM wallet_users WHERE mode=$1 AND address=$2`, input.Mode, input.Address).Scan(&target)
		if errors.Is(err, sql.ErrNoRows) {
			fail(w, http.StatusNotFound, "notice_wallet_unverified")
			return
		}
		if err != nil {
			s.noticeError(w, "resolve inbox recipient", err)
			return
		}
	}
	var id int64
	err = tx.QueryRowContext(ctx, `INSERT INTO inbox_messages (mode,target_user_id,title,body,created_by,request_key)
		VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, input.Mode, target, input.Title, input.Body, staff.Subject, input.RequestKey).Scan(&id)
	if err == nil {
		item, err = scanSentMessage(tx.QueryRowContext(ctx, sentQuery+` WHERE m.id=$1`, id))
	}
	if err == nil {
		_, err = appendNoticeEvent(ctx, tx, item.Mode, "inbox", id)
	}
	if err == nil {
		err = audit(ctx, tx, staff.Subject, "send_inbox_message", "inbox/"+item.ID+"/"+item.Audience, item.Mode)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		s.noticeError(w, "send inbox message", err)
		return
	}
	writeJSON(w, http.StatusCreated, item)
}

type inboxSession struct {
	userID    int64
	digest    string
	createdAt time.Time
	expiresAt time.Time
}

func (s *Server) requireInboxSession(w http.ResponseWriter, r *http.Request, mode string) (inboxSession, bool) {
	var session inboxSession
	token := sessionToken(r, walletCookie)
	if token == "" {
		fail(w, http.StatusUnauthorized, "wallet_session_required")
		return session, false
	}
	session.digest = digest(token)
	err := s.lookupInboxSession(r.Context(), mode, &session)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, http.StatusUnauthorized, "wallet_session_required")
		return session, false
	}
	if err != nil {
		s.serverError(w, "load inbox session", err)
	}
	return session, err == nil
}

func (s *Server) lookupInboxSession(ctx context.Context, mode string, session *inboxSession) error {
	return s.db.QueryRowContext(ctx, `SELECT u.id,u.created_at,s.expires_at FROM wallet_sessions s
		JOIN wallet_users u ON u.id=s.user_id WHERE s.token_digest=$1 AND u.mode=$2 AND s.site='trade' AND s.expires_at>now()`, session.digest, mode).
		Scan(&session.userID, &session.createdAt, &session.expiresAt)
}

func (s *Server) inboxHistory(w http.ResponseWriter, r *http.Request) {
	mode, ok := noticeMode(w, r)
	if !ok {
		return
	}
	session, ok := s.requireInboxSession(w, r, mode)
	if !ok {
		return
	}
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	items, err := readNoticePage(r.Context(), s.db, limit, scanInboxMessage, `SELECT id::text,title,body,sent_at
		FROM inbox_messages WHERE mode=$1 AND id<$2 AND (target_user_id=$3 OR (target_user_id IS NULL AND sent_at>=$4))
		ORDER BY id DESC LIMIT $5`, mode, cursor, session.userID, session.createdAt, limit+1)
	if err != nil {
		s.noticeError(w, "list inbox history", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(item inboxMessage) string { return item.ID }))
}
