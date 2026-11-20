package ops

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"
)

const announcementFields = `id::text, mode, title, body, revision, updated_at, published_at,
	CASE WHEN withdrawn_at IS NOT NULL THEN 'withdrawn' WHEN published_at IS NOT NULL THEN 'published' ELSE 'draft' END,
	published_at IS NOT NULL AND (title IS DISTINCT FROM published_title OR body IS DISTINCT FROM published_body)`

type announcement struct {
	ID          string     `json:"id"`
	Mode        string     `json:"mode"`
	Title       string     `json:"title"`
	Body        string     `json:"body"`
	Revision    int64      `json:"revision"`
	UpdatedAt   time.Time  `json:"updatedAt"`
	PublishedAt *time.Time `json:"publishedAt,omitempty"`
	Status      string     `json:"status"`
	HasChanges  bool       `json:"hasChanges"`
}

type announcementInput struct {
	Mode     string `json:"mode"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	Revision int64  `json:"revision"`
}

func scanAnnouncement(row scanner) (announcement, error) {
	var a announcement
	err := row.Scan(&a.ID, &a.Mode, &a.Title, &a.Body, &a.Revision, &a.UpdatedAt, &a.PublishedAt, &a.Status, &a.HasChanges)
	return a, err
}

func (s *Server) listAnnouncements(w http.ResponseWriter, r *http.Request, staff Staff) {
	if !canManageNotices(w, staff) {
		return
	}
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	mode := r.URL.Query().Get("mode")
	if mode != "" && !validMode(mode) {
		fail(w, http.StatusBadRequest, "invalid_mode")
		return
	}
	items, err := readNoticePage(r.Context(), s.db, limit, scanAnnouncement, `SELECT `+announcementFields+`
		FROM announcements WHERE id<$1 AND ($2='' OR mode=$2) ORDER BY id DESC LIMIT $3`, cursor, mode, limit+1)
	if err != nil {
		s.noticeError(w, "list announcements", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(a announcement) string { return a.ID }))
}

func (s *Server) createAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff) {
	s.saveAnnouncement(w, r, staff, false)
}

func (s *Server) editAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff) {
	s.saveAnnouncement(w, r, staff, true)
}

func (s *Server) saveAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff, edit bool) {
	if !canManageNotices(w, staff) {
		return
	}
	var input announcementInput
	if !readJSON(w, r, &input) {
		return
	}
	input.Title, input.Body = strings.TrimSpace(input.Title), strings.TrimSpace(input.Body)
	if !validMode(input.Mode) || !validNoticeText(input.Title, input.Body) || (edit && input.Revision < 1) {
		fail(w, http.StatusBadRequest, "invalid_notice")
		return
	}
	var id int64
	if edit {
		var ok bool
		if id, ok = noticeID(w, r); !ok {
			return
		}
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.noticeError(w, "begin announcement draft", err)
		return
	}
	defer tx.Rollback()
	var item announcement
	action, status := "create_announcement", http.StatusCreated
	if edit {
		item, err = scanAnnouncement(tx.QueryRowContext(ctx, `UPDATE announcements SET title=$3, body=$4,
			revision=revision+1, updated_at=clock_timestamp() WHERE id=$1 AND revision=$2 AND mode=$5
			RETURNING `+announcementFields, id, input.Revision, input.Title, input.Body, input.Mode))
		if errors.Is(err, sql.ErrNoRows) {
			fail(w, http.StatusConflict, "stale_announcement")
			return
		}
		action, status = "edit_announcement", http.StatusOK
	} else {
		item, err = scanAnnouncement(tx.QueryRowContext(ctx, `INSERT INTO announcements(mode,title,body)
			VALUES ($1,$2,$3) RETURNING `+announcementFields, input.Mode, input.Title, input.Body))
	}
	if err == nil {
		err = commitAnnouncement(ctx, tx, staff.Subject, action, item)
	}
	if err != nil {
		s.noticeError(w, "save announcement draft", err)
		return
	}
	writeJSON(w, status, item)
}

func commitAnnouncement(ctx context.Context, tx *sql.Tx, staff, action string, item announcement) error {
	if err := audit(ctx, tx, staff, action, "announcement/"+item.ID, item.Mode); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Server) publishAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff) {
	s.transitionAnnouncement(w, r, staff, true)
}

func (s *Server) withdrawAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff) {
	s.transitionAnnouncement(w, r, staff, false)
}

func (s *Server) transitionAnnouncement(w http.ResponseWriter, r *http.Request, staff Staff, publish bool) {
	if !canManageNotices(w, staff) {
		return
	}
	id, ok := noticeID(w, r)
	if !ok {
		return
	}
	var input struct {
		Revision int64 `json:"revision"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	ctx := r.Context()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.noticeError(w, "begin announcement publish", err)
		return
	}
	defer tx.Rollback()
	if err := lockNoticeEvents(ctx, tx); err != nil {
		s.noticeError(w, "lock announcement events", err)
		return
	}
	item, err := scanAnnouncement(tx.QueryRowContext(ctx, `SELECT `+announcementFields+` FROM announcements WHERE id=$1 FOR UPDATE`, id))
	if err != nil {
		s.noticeError(w, "load announcement for publishing", err)
		return
	}
	if item.Revision != input.Revision {
		fail(w, http.StatusConflict, "stale_announcement")
		return
	}
	if (!publish && item.Status != "published") || (publish && item.Status == "published" && !item.HasChanges) {
		writeJSON(w, http.StatusOK, item)
		return
	}
	event, err := appendNoticeEvent(ctx, tx, item.Mode, "announcement", nil)
	if err != nil {
		s.noticeError(w, "record announcement event", err)
		return
	}
	action := "withdraw_announcement"
	if publish {
		action = "publish_announcement"
		item, err = scanAnnouncement(tx.QueryRowContext(ctx, `UPDATE announcements SET published_title=title, published_body=body,
			published_event=$2, published_at=clock_timestamp(), withdrawn_at=NULL, revision=revision+1, updated_at=clock_timestamp()
			WHERE id=$1 RETURNING `+announcementFields, id, event))
	} else {
		item, err = scanAnnouncement(tx.QueryRowContext(ctx, `UPDATE announcements SET withdrawn_at=clock_timestamp(),
			revision=revision+1, updated_at=clock_timestamp() WHERE id=$1 RETURNING `+announcementFields, id))
	}
	if err == nil {
		err = commitAnnouncement(ctx, tx, staff.Subject, action, item)
	}
	if err != nil {
		s.noticeError(w, "publish or withdraw announcement", err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}

type publicAnnouncement struct {
	ID          string    `json:"id"`
	Title       string    `json:"title"`
	Body        string    `json:"body,omitempty"`
	Version     string    `json:"version"`
	PublishedAt time.Time `json:"publishedAt"`
}

func scanPublicAnnouncement(row scanner) (publicAnnouncement, error) {
	var item publicAnnouncement
	err := row.Scan(&item.ID, &item.Title, &item.Body, &item.Version, &item.PublishedAt)
	return item, err
}

func (s *Server) publicAnnouncements(w http.ResponseWriter, r *http.Request) {
	mode, ok := noticeMode(w, r)
	if !ok {
		return
	}
	cursor, limit, ok := pageRequest(w, r)
	if !ok {
		return
	}
	items, err := readNoticePage(r.Context(), s.db, limit, scanPublicAnnouncement, `SELECT id::text,published_title,
		'',published_event::text,published_at FROM announcements
		WHERE mode=$1 AND published_event<$2 AND withdrawn_at IS NULL ORDER BY published_event DESC LIMIT $3`, mode, cursor, limit+1)
	if err != nil {
		s.noticeError(w, "list public announcements", err)
		return
	}
	writeJSON(w, http.StatusOK, paged(items, limit, func(a publicAnnouncement) string { return a.Version }))
}

func (s *Server) publicAnnouncement(w http.ResponseWriter, r *http.Request) {
	mode, ok := noticeMode(w, r)
	if !ok {
		return
	}
	id, ok := noticeID(w, r)
	if !ok {
		return
	}
	item, err := scanPublicAnnouncement(s.db.QueryRowContext(r.Context(), `SELECT id::text,published_title,
		published_body,published_event::text,published_at FROM announcements
		WHERE mode=$1 AND id=$2 AND published_event IS NOT NULL AND withdrawn_at IS NULL`, mode, id))
	if err != nil {
		s.noticeError(w, "read public announcement", err)
		return
	}
	writeJSON(w, http.StatusOK, item)
}
