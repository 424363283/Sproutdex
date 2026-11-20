package push

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"time"

	"github.com/lib/pq"
)

// Run listens for public changes and broadcasts the latest version per topic.
func (s *Server) Run(ctx context.Context, db *sql.DB, dsn, schema string) {
	for ctx.Err() == nil {
		if err := s.listen(ctx, db, dsn, schema); err != nil && ctx.Err() == nil {
			slog.Warn("public push database listener unavailable", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * time.Second):
		}
	}
}

func (s *Server) listen(ctx context.Context, db *sql.DB, dsn, schema string) error {
	var channel string
	query, cancel := context.WithTimeout(ctx, 5*time.Second)
	err := db.QueryRowContext(query, "SELECT 'sprout_public_push_' || md5($1::text)", schema).Scan(&channel)
	cancel()
	if err != nil {
		return errors.New("could not resolve the public push channel")
	}
	listener := pq.NewListener(dsn, time.Second, 20*time.Second, nil)
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()
	defer listener.Close()
	if err := listener.Listen(channel); err != nil {
		return errors.New("could not listen for public changes")
	}
	defer s.update(versions{}, false)

	revisions := "SELECT mode, topic, version::text FROM " + pq.QuoteIdentifier(schema) + ".public_push_versions"
	for {
		// LISTEN is established before reading the initial version, so changes
		// committed during the read are queued. pg reconnects deliver a nil
		// notification that also causes a fresh read.
		query, cancel := context.WithTimeout(ctx, 5*time.Second)
		next, err := readVersions(query, db, revisions)
		cancel()
		if err != nil {
			return errors.New("could not read public topic versions")
		}
		s.update(next, true)
		select {
		case <-ctx.Done():
			return nil
		case _, ok := <-listener.Notify:
			if !ok {
				return errors.New("public push listener closed")
			}
		}
	}
}

func readVersions(ctx context.Context, db *sql.DB, query string) (versions, error) {
	next := versions{make(map[string]string), make(map[string]string)}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return next, err
	}
	defer rows.Close()
	for rows.Next() {
		var mode, topic, version string
		if err := rows.Scan(&mode, &topic, &version); err != nil {
			return next, err
		}
		index := 0
		if mode == "testnet" {
			index = 1
		}
		next[index][topic] = version
	}
	return next, rows.Err()
}
