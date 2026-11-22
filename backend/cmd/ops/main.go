package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"vector-perps/backend/internal/events"
	"vector-perps/backend/internal/funding"
	"vector-perps/backend/internal/ops"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context) error {
	args := os.Args[1:]
	bootstrap := len(args) == 2 && args[0] == "bootstrap-admin"
	if len(args) != 0 && !bootstrap {
		return errors.New("usage: ops [bootstrap-admin USERNAME]")
	}
	addr := os.Getenv("SPROUT_OPS_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8081"
	}
	dsn := os.Getenv("SPROUT_OPS_DATABASE_URL")
	if dsn == "" {
		return errors.New("SPROUT_OPS_DATABASE_URL is required")
	}
	authKey, err := staffAuthKey()
	if err != nil {
		return err
	}

	oidc := ops.OIDCConfig{
		Issuer: os.Getenv("SPROUT_OPS_OIDC_ISSUER"), ClientID: os.Getenv("SPROUT_OPS_OIDC_CLIENT_ID"),
		ClientSecret: os.Getenv("SPROUT_OPS_OIDC_CLIENT_SECRET"), MFAACR: os.Getenv("SPROUT_OPS_OIDC_MFA_ACR"),
	}
	if raw := os.Getenv("SPROUT_OPS_STAFF_ROLES"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &oidc.Roles); err != nil || len(oidc.Roles) == 0 {
			return errors.New("SPROUT_OPS_STAFF_ROLES must be a JSON object assigning a role to each OIDC subject")
		}
	}
	config := ops.Config{
		TradeOrigin: os.Getenv("SPROUT_OPS_TRADE_ORIGIN"), AdminOrigin: os.Getenv("SPROUT_OPS_ADMIN_ORIGIN"),
		PartnerOrigin:     os.Getenv("SPROUT_PARTNERS_ORIGIN"),
		PartnerStaff:      strings.Split(os.Getenv("SPROUT_PARTNERS_STAFF_SUBJECTS"), ","),
		AllowLoopbackHTTP: os.Getenv("SPROUT_OPS_ALLOW_LOOPBACK_HTTP") == "1",
		InternalToken:     os.Getenv("SPROUT_OPS_INTERNAL_TOKEN"),
		OIDC:              oidc,
		StaffAuthKey:      authKey,
		EventsSimulation:  os.Getenv("SPROUT_EVENTS_SIMULATION") == "true",
	}
	if config.AllowLoopbackHTTP && config.TradeOrigin == "" {
		config.TradeOrigin = "http://127.0.0.1:5173"
	}
	if config.AllowLoopbackHTTP && config.AdminOrigin == "" {
		config.AdminOrigin = "http://127.0.0.1:5174"
	}
	if bootstrap && config.AdminOrigin == "" {
		return errors.New("SPROUT_OPS_ADMIN_ORIGIN is required to issue an administrator enrollment link")
	}

	db, err := openOpsDatabase(dsn, os.Getenv("SPROUT_OPS_DATABASE_SCHEMA"))
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(12)
	db.SetMaxIdleConns(6)
	db.SetConnMaxIdleTime(10 * time.Minute)
	startup, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := db.PingContext(startup); err != nil {
		if errors.Is(err, errOpsSchemaUnavailable) {
			return err
		}
		return errors.New("unable to connect to the ops database")
	}
	if bootstrap {
		if authKey == "" {
			return errors.New("SPROUT_OPS_AUTH_KEY or SPROUT_OPS_AUTH_KEY_FILE is required to create a local administrator")
		}
		if err := ops.Migrate(startup, db); err != nil {
			return err
		}
		invitation, err := ops.BootstrapStaff(startup, db, args[1], authKey)
		if err != nil {
			return err
		}
		fmt.Printf("One-time enrollment link (expires %s)\n%s/#enroll?token=%s\n",
			invitation.ExpiresAt.Local().Format(time.RFC3339), strings.TrimRight(config.AdminOrigin, "/"), invitation.Token)
		return nil
	}
	if raw := os.Getenv("SPROUT_REAL_EVENTS"); raw != "" && raw != "false" {
		if raw != "true" {
			return errors.New("SPROUT_REAL_EVENTS must be true or false")
		}
		schema := os.Getenv("SPROUT_REAL_EVENTS_DATABASE_SCHEMA")
		if schema == "" || strings.EqualFold(schema, os.Getenv("SPROUT_OPS_DATABASE_SCHEMA")) || strings.EqualFold(schema, "public") {
			return errors.New("SPROUT_REAL_EVENTS_DATABASE_SCHEMA must be a distinct, explicitly provisioned PostgreSQL schema")
		}
		custodyDB, err := openOpsDatabase(dsn, schema)
		if err != nil {
			return err
		}
		defer custodyDB.Close()
		custodyDB.SetMaxOpenConns(8)
		custodyDB.SetMaxIdleConns(4)
		config.RealEvents, err = events.OpenCash(startup, custodyDB, events.CashConfig{
			Network: os.Getenv("SPROUT_REAL_EVENTS_NETWORK"), Address: os.Getenv("SPROUT_REAL_EVENTS_CUSTODY"),
			Treasury: os.Getenv("SPROUT_REAL_EVENTS_TREASURY"), Token: os.Getenv("SPROUT_REAL_EVENTS_TOKEN"),
			MaxTransfer: os.Getenv("SPROUT_REAL_EVENTS_MAX_TRANSFER"), MaxCustody: os.Getenv("SPROUT_REAL_EVENTS_MAX_CUSTODY"),
			PartnerTreasury: os.Getenv("SPROUT_PARTNER_TREASURY"),
		})
		if err != nil {
			return err
		}
	}
	s, err := ops.New(startup, db, config)
	if err != nil {
		return err
	}
	if err := ops.Migrate(startup, db); err != nil {
		return err
	}
	listenerDSN, err := opsDatabaseDSN(dsn, os.Getenv("SPROUT_OPS_DATABASE_SCHEMA"))
	if err != nil {
		return err
	}
	go s.RunNotices(ctx, listenerDSN)
	if role := os.Getenv("SPROUT_RENDER_ROLE"); (config.EventsSimulation || config.RealEvents != nil) && role != "admin" && role != "partners" {
		go s.RunEvents(ctx)
	}

	observer := funding.NewObserver()
	go s.RunWorker(ctx, func(ctx context.Context, item ops.Transfer) (ops.Observation, error) {
		direction := item.Direction
		if direction == "withdrawal" {
			direction = "withdraw"
		}
		proof, err := observer.Observe(ctx, funding.Job{
			Address: item.Address, Mode: item.Mode, Direction: direction, SourceTxHash: item.SourceTxHash,
			CoreNonce: item.CoreNonce, Status: item.Status, CreatedAt: item.CreatedAt, Evidence: item.Evidence,
		})
		return ops.Observation{
			Status: proof.Status, Amount: proof.Amount, ReceivedAmount: proof.ReceivedAmount,
			DestinationTxHash: proof.DestinationTxHash, Evidence: proof.Evidence,
		}, err
	})

	server := http.Server{
		Addr: addr, Handler: s.Handler(), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 45 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdown, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("Sprout ops listening on %s", addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func staffAuthKey() (string, error) {
	key := os.Getenv("SPROUT_OPS_AUTH_KEY")
	path := os.Getenv("SPROUT_OPS_AUTH_KEY_FILE")
	if path == "" {
		return key, nil
	}
	if key != "" {
		return "", errors.New("configure only one of SPROUT_OPS_AUTH_KEY and SPROUT_OPS_AUTH_KEY_FILE")
	}
	data, err := os.ReadFile(path)
	if err != nil || strings.TrimSpace(string(data)) == "" {
		return "", errors.New("unable to read SPROUT_OPS_AUTH_KEY_FILE")
	}
	return strings.TrimSpace(string(data)), nil
}
