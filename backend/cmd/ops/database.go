package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"net"
	"net/url"
	"regexp"
	"strings"

	"github.com/lib/pq"
)

var (
	opsSchemaName           = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)
	errOpsDatabaseURL       = errors.New("invalid SPROUT_OPS_DATABASE_URL")
	errOpsSchemaUnavailable = errors.New("unable to use SPROUT_OPS_DATABASE_SCHEMA; verify the schema exists and the ops role has access")
)

func openOpsDatabase(dsn, schema string) (*sql.DB, error) {
	dsn, err := opsDatabaseDSN(dsn, schema)
	if err != nil {
		return nil, err
	}
	connector, err := pq.NewConnector(dsn)
	if err != nil {
		return nil, errOpsDatabaseURL
	}
	if schema == "" {
		return sql.OpenDB(connector), nil
	}
	return sql.OpenDB(opsSchemaConnector{Connector: connector, schema: schema}), nil
}

func opsDatabaseDSN(dsn, schema string) (string, error) {
	if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		dbURL, err := url.Parse(dsn)
		if err != nil {
			return "", errOpsDatabaseURL
		}
		host := strings.TrimSuffix(strings.ToLower(dbURL.Hostname()), ".")
		supabase := strings.HasSuffix(host, ".supabase.co") || strings.HasSuffix(host, ".pooler.supabase.com")
		if supabase && schema == "" {
			return "", errors.New("SPROUT_OPS_DATABASE_SCHEMA is required for Supabase")
		}
		if schema != "" {
			query, err := url.ParseQuery(dbURL.RawQuery)
			if err != nil || host == "" || query.Has("host") || query.Has("hostaddr") || query.Has("port") || query.Has("service") || len(query["sslmode"]) > 1 {
				return "", errOpsDatabaseURL
			}
			if supabase {
				if dbURL.Port() != "" && dbURL.Port() != "5432" {
					return "", errors.New("Supabase requires a direct or session pooler connection on port 5432")
				}
				if query.Get("sslmode") != "verify-full" {
					return "", errors.New("Supabase requires sslmode=verify-full in SPROUT_OPS_DATABASE_URL")
				}
				if dbURL.Port() == "" {
					dbURL.Host = net.JoinHostPort(dbURL.Hostname(), "5432")
					dsn = dbURL.String()
				}
			}
		}
	} else if schema != "" {
		return "", errors.New("SPROUT_OPS_DATABASE_URL must be a PostgreSQL URL when SPROUT_OPS_DATABASE_SCHEMA is set")
	}

	if schema != "" && (!opsSchemaName.MatchString(schema) || schema == "public" || schema == "information_schema" || strings.HasPrefix(schema, "pg_")) {
		return "", errors.New("SPROUT_OPS_DATABASE_SCHEMA must identify a dedicated PostgreSQL schema")
	}
	return dsn, nil
}

type opsSchemaConnector struct {
	*pq.Connector
	schema string
}

func (c opsSchemaConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	if err := setOpsSchema(ctx, conn, c.schema); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

func setOpsSchema(ctx context.Context, conn driver.Conn, schema string) error {
	// The session pooler preserves SET commands for the life of the connection.
	execer := conn.(driver.ExecerContext)
	if _, err := execer.ExecContext(ctx, "SET search_path TO "+pq.QuoteIdentifier(schema), nil); err != nil {
		return errOpsSchemaUnavailable
	}
	// PostgreSQL accepts SET even when the requested schema is inaccessible.
	queryer := conn.(driver.QueryerContext)
	rows, err := queryer.QueryContext(ctx, "SELECT pg_catalog.current_schema()::text", nil)
	if err != nil {
		return errOpsSchemaUnavailable
	}
	defer rows.Close()
	var current [1]driver.Value
	if err := rows.Next(current[:]); err != nil || current[0] != schema {
		return errOpsSchemaUnavailable
	}
	return nil
}
