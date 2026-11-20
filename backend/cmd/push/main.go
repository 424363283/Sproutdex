package main

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"vector-perps/backend/internal/push"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) error {
	dsn := os.Getenv("SPROUT_PUSH_DATABASE_URL")
	if dsn == "" {
		return errors.New("SPROUT_PUSH_DATABASE_URL is required")
	}
	schema := os.Getenv("SPROUT_PUSH_DATABASE_SCHEMA")
	if schema == "" {
		schema = "public"
	}
	addr := os.Getenv("SPROUT_PUSH_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8086"
	}
	origins := os.Getenv("SPROUT_PUSH_ORIGINS")
	if origins == "" {
		origins = "http://127.0.0.1:5173"
	}
	public, err := push.New(origins)
	if err != nil {
		return err
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return errors.New("invalid SPROUT_PUSH_DATABASE_URL")
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(1)

	go public.Run(ctx, db, dsn, schema)
	server := &http.Server{Addr: addr, Handler: public.Handler(), ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("Sprout public push listening on %s", addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
