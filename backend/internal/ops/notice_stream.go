package ops

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/lib/pq"
)

const noticeHeartbeat = 20 * time.Second
const noticeBatch = 100

type noticeEvent struct {
	id             int64
	publicRevision int64
	mode           string
	kind           string
	target         sql.NullInt64
	message        inboxMessage
}

type noticeSubscription struct {
	mode    string
	session *inboxSession
	queue   chan noticeEvent
	done    chan struct{}
}

type noticeHub struct {
	mu      sync.Mutex
	ready   bool
	clients map[*noticeSubscription]struct{}
}

func (h *noticeHub) subscribe(mode string, session *inboxSession) (*noticeSubscription, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.ready || len(h.clients) >= 2048 {
		return nil, false
	}
	sub := &noticeSubscription{mode: mode, session: session, queue: make(chan noticeEvent, 32), done: make(chan struct{})}
	h.clients[sub] = struct{}{}
	return sub, true
}

func (h *noticeHub) remove(sub *noticeSubscription) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(sub)
}

func (h *noticeHub) removeLocked(sub *noticeSubscription) {
	if _, ok := h.clients[sub]; ok {
		delete(h.clients, sub)
		close(sub.done)
	}
}

func (h *noticeHub) revoke(token string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.clients {
		if sub.session != nil && sub.session.digest == token {
			h.removeLocked(sub)
		}
	}
}

func (h *noticeHub) setReady(ready bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.ready = ready
	if !ready {
		for sub := range h.clients {
			h.removeLocked(sub)
		}
	}
}

func (h *noticeHub) recipients(event *noticeEvent) []*noticeSubscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	subs := make([]*noticeSubscription, 0, len(h.clients))
	for sub := range h.clients {
		if event == nil {
			if sub.session != nil {
				subs = append(subs, sub)
			}
			continue
		}
		if sub.mode != event.mode || (event.kind == "inbox") != (sub.session != nil) {
			continue
		}
		if sub.session == nil || (event.target.Valid && event.target.Int64 == sub.session.userID) ||
			(!event.target.Valid && !event.message.SentAt.Before(sub.session.createdAt)) {
			subs = append(subs, sub)
		}
	}
	return subs
}

func (h *noticeHub) enqueue(sub *noticeSubscription, event noticeEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.clients[sub]; ok {
		select {
		case sub.queue <- event:
		default:
			h.removeLocked(sub)
		}
	}
}

func (s *Server) activeNoticeSessions(ctx context.Context, subs []*noticeSubscription) (map[string]bool, error) {
	active := make(map[string]bool, len(subs))
	if len(subs) == 0 {
		return active, nil
	}
	keys := make([]string, 0, len(subs))
	for _, sub := range subs {
		keys = append(keys, sub.session.digest)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT token_digest FROM wallet_sessions
		WHERE token_digest=ANY($1) AND site='trade' AND expires_at>now()`, pq.Array(keys))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		active[key] = true
	}
	return active, rows.Err()
}

const eventQuery = `SELECT e.id,coalesce(e.public_revision,0),e.mode,e.kind,m.target_user_id,
	coalesce(m.id::text,''),coalesce(m.title,''),coalesce(m.body,''),coalesce(m.sent_at,'epoch'::timestamptz)
	FROM notice_events e LEFT JOIN inbox_messages m ON m.id=e.inbox_id`

func scanNoticeEvent(row scanner) (noticeEvent, error) {
	var event noticeEvent
	err := row.Scan(&event.id, &event.publicRevision, &event.mode, &event.kind, &event.target,
		&event.message.ID, &event.message.Title, &event.message.Body, &event.message.SentAt)
	return event, err
}

func (s *Server) noticeHead(ctx context.Context) (int64, error) {
	var head int64
	err := s.db.QueryRowContext(ctx, "SELECT coalesce(max(id),0) FROM notice_events").Scan(&head)
	return head, err
}

func (s *Server) dispatchNotices(ctx context.Context, cursor *int64) error {
	for ctx.Err() == nil {
		items, err := readNoticePage(ctx, s.db, noticeBatch, scanNoticeEvent,
			eventQuery+" WHERE e.id>$1 ORDER BY e.id LIMIT $2", *cursor, noticeBatch)
		if err != nil {
			return err
		}
		for _, event := range items {
			subs := s.notices.recipients(&event)
			if event.kind == "inbox" {
				active, err := s.activeNoticeSessions(ctx, subs)
				if err != nil {
					return err
				}
				for _, sub := range subs {
					if active[sub.session.digest] {
						s.notices.enqueue(sub, event)
					} else {
						s.notices.remove(sub)
					}
				}
			} else {
				for _, sub := range subs {
					s.notices.enqueue(sub, event)
				}
			}
			*cursor = event.id
		}
		if len(items) < noticeBatch {
			return nil
		}
	}
	return ctx.Err()
}

// RunNotices uses one database listener per service process. Durable event IDs
// recover notifications lost while the listener was disconnected.
func (s *Server) RunNotices(ctx context.Context, dsn string) {
	for ctx.Err() == nil {
		if err := s.listenNotices(ctx, dsn); err != nil && ctx.Err() == nil {
			s.log.Error("notice listener unavailable", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

func (s *Server) listenNotices(ctx context.Context, dsn string) error {
	var channel string
	if err := s.db.QueryRowContext(ctx, "SELECT 'sprout_notice_' || md5(current_schema())").Scan(&channel); err != nil {
		return err
	}
	listener := pq.NewListener(dsn, time.Second, 20*time.Second, nil)
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()
	defer listener.Close()
	if err := listener.Listen(channel); err != nil {
		return errors.New("could not subscribe to database notices")
	}
	// LISTEN first, then read the starting watermark before accepting streams.
	cursor, err := s.noticeHead(ctx)
	if err != nil {
		return err
	}
	s.notices.setReady(true)
	defer s.notices.setReady(false)
	heartbeat := time.NewTicker(noticeHeartbeat)
	defer heartbeat.Stop()
	retry := false
	for {
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-listener.Notify:
			if !ok {
				return errors.New("database notice listener closed")
			}
			retry = true
		case <-heartbeat.C:
			subs := s.notices.recipients(nil)
			active, err := s.activeNoticeSessions(ctx, subs)
			if err == nil {
				for _, sub := range subs {
					if !active[sub.session.digest] {
						s.notices.remove(sub)
					}
				}
			}
		}
		if retry {
			work, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := s.dispatchNotices(work, &cursor)
			cancel()
			retry = err != nil
			if retry && ctx.Err() == nil {
				s.log.Warn("notice dispatch will retry", "error", err)
			}
		}
	}
}

func (s *Server) announcementStream(w http.ResponseWriter, r *http.Request) {
	s.noticeStream(w, r, false)
}

func (s *Server) inboxStream(w http.ResponseWriter, r *http.Request) {
	s.noticeStream(w, r, true)
}

func (s *Server) noticeStream(w http.ResponseWriter, r *http.Request, private bool) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if origin := r.Header.Get("Origin"); origin != "" && origin != s.tradeOrigin.String() {
		fail(w, http.StatusForbidden, "origin_mismatch")
		return
	}
	mode, ok := noticeMode(w, r)
	if !ok {
		return
	}
	var session *inboxSession
	start, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if private {
		identity, ok := s.requireInboxSession(w, r.WithContext(start), mode)
		if !ok {
			return
		}
		session = &identity
	}
	sub, ok := s.notices.subscribe(mode, session)
	if !ok {
		fail(w, http.StatusServiceUnavailable, "notice_stream_unavailable")
		return
	}
	defer s.notices.remove(sub)
	ctx := r.Context()
	var head int64
	var err error
	if private {
		head, err = s.noticeHead(start)
	} else {
		err = s.db.QueryRowContext(start, `SELECT coalesce(max(public_revision),0)
			FROM notice_events WHERE mode=$1 AND kind='announcement'`, mode).Scan(&head)
	}
	if err != nil {
		s.serverError(w, "read notice watermark", err)
		return
	}
	cancel()
	response := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	if !writeNoticeFrame(w, response, "retry: 3000\n\n") {
		return
	}
	cursor := head
	var expiry <-chan time.Time
	if private {
		timer := time.NewTimer(time.Until(session.expiresAt))
		defer timer.Stop()
		expiry = timer.C
		lastID := r.Header.Get("Last-Event-ID")
		if lastID == "" {
			lastID = r.URL.Query().Get("after")
		}
		if previous, err := strconv.ParseInt(lastID, 10, 64); err == nil && previous >= 0 && previous < head {
			if !s.replayInbox(ctx, w, response, sub, previous, head) {
				return
			}
		}
	}
	if !writeNoticeEvent(w, response, head, "ready", struct{}{}) {
		return
	}
	heartbeat := time.NewTicker(noticeHeartbeat)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-sub.done:
			return
		case <-expiry:
			return
		case <-heartbeat.C:
			if !writeNoticeFrame(w, response, ": keepalive\n\n") {
				return
			}
		case event := <-sub.queue:
			eventID := event.id
			if !private {
				eventID = event.publicRevision
			}
			if eventID <= cursor {
				continue
			}
			select {
			case <-sub.done:
				return
			default:
			}
			if !writeStreamNotice(w, response, event) {
				return
			}
			cursor = eventID
		}
	}
}

func (s *Server) replayInbox(ctx context.Context, w http.ResponseWriter, response *http.ResponseController, sub *noticeSubscription, cursor, head int64) bool {
	session := *sub.session
	for cursor < head {
		select {
		case <-sub.done:
			return false
		default:
		}
		if err := s.lookupInboxSession(ctx, sub.mode, &session); err != nil {
			return false
		}
		events, err := readNoticePage(ctx, s.db, noticeBatch, scanNoticeEvent, eventQuery+`
			WHERE e.mode=$1 AND e.kind='inbox' AND e.id>$2 AND e.id<=$3
			AND (m.target_user_id=$4 OR (m.target_user_id IS NULL AND m.sent_at>=$5))
			ORDER BY e.id LIMIT $6`, sub.mode, cursor, head, session.userID, session.createdAt, noticeBatch)
		if err != nil {
			return false
		}
		for _, event := range events {
			select {
			case <-sub.done:
				return false
			default:
			}
			if !writeStreamNotice(w, response, event) {
				return false
			}
			cursor = event.id
		}
		if len(events) < noticeBatch {
			return true
		}
	}
	return true
}

func writeStreamNotice(w http.ResponseWriter, response *http.ResponseController, event noticeEvent) bool {
	if event.kind == "inbox" {
		return writeNoticeEvent(w, response, event.id, "inbox.message", event.message)
	}
	return writeNoticeEvent(w, response, event.publicRevision, "announcements.changed", map[string]string{
		"mode": event.mode, "version": strconv.FormatInt(event.publicRevision, 10),
	})
}

func writeNoticeEvent(w http.ResponseWriter, response *http.ResponseController, id int64, name string, data any) bool {
	payload, err := json.Marshal(data)
	if err != nil {
		return false
	}
	return writeNoticeFrame(w, response, fmt.Sprintf("id: %d\nevent: %s\ndata: %s\n\n", id, name, payload))
}

func writeNoticeFrame(w http.ResponseWriter, response *http.ResponseController, frame string) bool {
	// Bound each flush separately so an idle stream outlives the JSON deadline.
	err := response.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err != nil && !errors.Is(err, http.ErrNotSupported) {
		return false
	}
	_, err = w.Write([]byte(frame))
	if err != nil || response.Flush() != nil {
		return false
	}
	_ = response.SetWriteDeadline(time.Time{})
	return true
}
