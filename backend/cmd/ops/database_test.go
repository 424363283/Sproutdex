package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"

	"vector-perps/backend/internal/ops"
)

func TestOpsDatabaseConfiguration(t *testing.T) {
	const managedURL = "postgres://sprout_backend@db.example.supabase.co/postgres"
	const poolerURL = "postgres://sprout_backend.example@aws-0-region.pooler.supabase.com"
	const localURL = "postgres://localhost/postgres?sslmode=disable"
	cases := []struct {
		name, dsn, schema, wantError string
	}{
		{name: "legacy local", dsn: localURL},
		{name: "local scoped", dsn: localURL, schema: "sprout_ops"},
		{name: "Supabase direct", dsn: managedURL + "?sslmode=verify-full", schema: "sprout_ops"},
		{name: "Supabase session pooler", dsn: poolerURL + ":5432/postgres?sslmode=verify-full", schema: "sprout_ops"},
		{name: "Supabase default schema rejected", dsn: managedURL, wantError: "DATABASE_SCHEMA is required"},
		{name: "Supabase unverified TLS rejected", dsn: managedURL + "?sslmode=require", schema: "sprout_ops", wantError: "sslmode=verify-full"},
		{name: "transaction pooler rejected", dsn: poolerURL + ":6543/postgres?sslmode=verify-full", schema: "sprout_ops", wantError: "port 5432"},
		{name: "port override rejected", dsn: managedURL + "?sslmode=verify-full&port=6543", schema: "sprout_ops", wantError: "invalid SPROUT_OPS_DATABASE_URL"},
		{name: "TLS mode override rejected", dsn: managedURL + "?sslmode=verify-full&sslmode=disable", schema: "sprout_ops", wantError: "invalid SPROUT_OPS_DATABASE_URL"},
		{name: "public rejected", dsn: localURL, schema: "public", wantError: "dedicated PostgreSQL schema"},
		{name: "multiple schemas rejected", dsn: localURL, schema: "sprout_ops,public", wantError: "dedicated PostgreSQL schema"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, err := openOpsDatabase(tc.dsn, tc.schema)
			if db != nil {
				defer db.Close()
			}
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("expected error containing %q, got %v", tc.wantError, err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestOpsDatabaseSchemaIsolation(t *testing.T) {
	dsn := os.Getenv("SPROUT_OPS_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("SPROUT_OPS_TEST_DATABASE_URL is required for the PostgreSQL integration test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	schema := "ops_scope_" + strings.ToLower(rand.Text())
	owner, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer owner.Close()
	db, err := openOpsDatabase(dsn, schema)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	if err := db.PingContext(ctx); !errors.Is(err, errOpsSchemaUnavailable) {
		t.Fatalf("expected a missing schema to prevent startup, got %v", err)
	}
	if _, err := owner.ExecContext(ctx, "CREATE SCHEMA "+pq.QuoteIdentifier(schema)); err != nil {
		t.Fatal(err)
	}
	defer func() {
		dropCtx, dropCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer dropCancel()
		if _, err := owner.ExecContext(dropCtx, "DROP SCHEMA "+pq.QuoteIdentifier(schema)+" CASCADE"); err != nil {
			t.Error(err)
		}
	}()

	if err := ops.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		// Hold both connections until the end to force two PostgreSQL sessions.
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		var current string
		var path pq.StringArray
		var migrated bool
		err = conn.QueryRowContext(ctx, `
			SELECT current_schema(), current_schemas(false)::text[],
				to_regclass($1) IS NOT NULL
		`, schema+".transfers").Scan(&current, &path, &migrated)
		if err != nil {
			t.Fatal(err)
		}
		if current != schema || len(path) != 1 || path[0] != schema || !migrated {
			t.Fatalf("expected isolated schema %q with migrated tables, got schema %q, search path %q, migrated %t", schema, current, path, migrated)
		}
	}
}
