CREATE TABLE IF NOT EXISTS event_rules (
    revision bigint PRIMARY KEY CHECK (revision > 0),
    settings jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO event_rules (revision, settings)
SELECT 1, jsonb_build_object('enabled', true, 'maxOpenBySymbol', jsonb_build_object('BTC', 16, 'ETH', 9), 'markets',
    jsonb_agg(jsonb_build_object('symbol', symbol, 'seconds', seconds, 'profitBps', 8500,
        'minAmount', '3', 'maxAmount', maximum, 'maxOpen', max_open, 'enabled', true) ORDER BY symbol, seconds))
FROM (VALUES
    ('BTC',180,'400',4), ('BTC',300,'2400',8), ('BTC',600,'1200',4),
    ('BTC',900,'800',3), ('BTC',1800,'400',1), ('BTC',3600,'400',1),
    ('ETH',180,'400',4), ('ETH',300,'400',4), ('ETH',600,'300',4), ('ETH',1800,'100',1)
) AS markets(symbol, seconds, maximum, max_open)
ON CONFLICT (revision) DO NOTHING;

CREATE TABLE IF NOT EXISTS event_control (
    id integer PRIMARY KEY CHECK (id = 1),
    revision bigint NOT NULL REFERENCES event_rules(revision)
);
INSERT INTO event_control VALUES (1, 1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS event_wallets (
    address text PRIMARY KEY,
    user_id bigint NOT NULL UNIQUE REFERENCES wallet_users(id)
);

CREATE TABLE IF NOT EXISTS event_accounts (
    account text PRIMARY KEY,
    balance bigint NOT NULL DEFAULT 0,
    CHECK (balance >= 0 OR account = 'issuance')
);

CREATE TABLE IF NOT EXISTS event_feeds (
    id bigserial PRIMARY KEY,
    ended_at timestamptz
);
CREATE TABLE IF NOT EXISTS event_prices (
    id bigserial PRIMARY KEY,
    feed_id bigint NOT NULL REFERENCES event_feeds(id),
    symbol text NOT NULL REFERENCES event_assets(symbol),
    price numeric NOT NULL CHECK (price > 0),
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS event_prices_time ON event_prices(symbol, observed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS event_prices_expiry ON event_prices(observed_at);

CREATE TABLE IF NOT EXISTS event_orders (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    revision bigint NOT NULL REFERENCES event_rules(revision),
    symbol text NOT NULL REFERENCES event_assets(symbol),
    direction text NOT NULL CHECK (direction IN ('up', 'down')),
    stake bigint NOT NULL CHECK (stake > 0),
    profit bigint NOT NULL CHECK (profit >= 0),
    profit_bps integer NOT NULL CHECK (profit_bps BETWEEN 1 AND 10000),
    entry_sample bigint NOT NULL REFERENCES event_prices(id),
    accepted_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > accepted_at),
    next_attempt_at timestamptz NOT NULL,
    close_sample bigint REFERENCES event_prices(id),
    next_sample bigint REFERENCES event_prices(id),
    outcome text CHECK (outcome IN ('win', 'loss', 'tie', 'void')),
    settled_at timestamptz,
    reason text,
    payout bigint CHECK (payout >= 0),
    CHECK ((outcome IS NULL) = (settled_at IS NULL)),
    CHECK ((outcome IS NULL) = (payout IS NULL))
);
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'event_prices'::regclass AND conname = 'event_prices_symbol_check') THEN
        ALTER TABLE event_prices DROP CONSTRAINT event_prices_symbol_check,
            ADD CONSTRAINT event_prices_symbol_fkey FOREIGN KEY (symbol) REFERENCES event_assets(symbol);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'event_orders'::regclass AND conname = 'event_orders_symbol_check') THEN
        ALTER TABLE event_orders DROP CONSTRAINT event_orders_symbol_check,
            ADD CONSTRAINT event_orders_symbol_fkey FOREIGN KEY (symbol) REFERENCES event_assets(symbol);
    END IF;
END;
$$;
CREATE INDEX IF NOT EXISTS event_orders_due ON event_orders(next_attempt_at, id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_open_symbol ON event_orders(symbol, expires_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_user_open ON event_orders(user_id, expires_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_user_history ON event_orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS event_orders_accepted ON event_orders(accepted_at);
CREATE INDEX IF NOT EXISTS event_orders_entry_sample ON event_orders(entry_sample);
CREATE INDEX IF NOT EXISTS event_orders_close_sample ON event_orders(close_sample) WHERE close_sample IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_orders_next_sample ON event_orders(next_sample) WHERE next_sample IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_orders_user_settled ON event_orders(user_id, settled_at DESC, id DESC) WHERE settled_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_risk_policy (
    id integer PRIMARY KEY CHECK (id = 1),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    enabled boolean NOT NULL DEFAULT false,
    win_limit integer NOT NULL DEFAULT 0 CHECK (win_limit >= 0),
    profit_limit bigint NOT NULL DEFAULT 0 CHECK (profit_limit >= 0),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO event_risk_policy (id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS event_risk_flags (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    win_streak bigint NOT NULL CHECK (win_streak >= 0),
    net_profit numeric NOT NULL,
    win_limit integer NOT NULL,
    profit_limit bigint NOT NULL,
    flagged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    released_at timestamptz
);
CREATE INDEX IF NOT EXISTS event_risk_user_release ON event_risk_flags(user_id,released_at DESC) WHERE released_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_journals (
    id bigserial PRIMARY KEY,
    user_id bigint REFERENCES wallet_users(id),
    kind text NOT NULL CHECK (kind IN ('seed', 'credit', 'to_event', 'to_funding', 'order', 'settlement')),
    request_key text,
    fingerprint text,
    order_id bigint REFERENCES event_orders(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (user_id, request_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS event_credit_once ON event_journals(user_id) WHERE kind = 'credit';
CREATE UNIQUE INDEX IF NOT EXISTS event_settle_once ON event_journals(order_id) WHERE kind = 'settlement';
CREATE UNIQUE INDEX IF NOT EXISTS event_seed_once ON event_journals(kind) WHERE kind = 'seed';
CREATE INDEX IF NOT EXISTS event_journals_user_history ON event_journals(user_id, id DESC);

-- Each posting records a matched debit and credit in the same row.
CREATE TABLE IF NOT EXISTS event_postings (
    id bigserial PRIMARY KEY,
    journal_id bigint NOT NULL REFERENCES event_journals(id),
    debit text NOT NULL REFERENCES event_accounts(account),
    credit text NOT NULL REFERENCES event_accounts(account),
    amount bigint NOT NULL CHECK (amount > 0),
    CHECK (debit <> credit)
);
CREATE INDEX IF NOT EXISTS event_postings_journal ON event_postings(journal_id);

CREATE OR REPLACE FUNCTION event_ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'event ledger is append-only';
END;
$$;
CREATE OR REPLACE TRIGGER event_journals_append_only BEFORE UPDATE OR DELETE ON event_journals
    FOR EACH ROW EXECUTE FUNCTION event_ledger_append_only();
CREATE OR REPLACE TRIGGER event_postings_append_only BEFORE UPDATE OR DELETE ON event_postings
    FOR EACH ROW EXECUTE FUNCTION event_ledger_append_only();

INSERT INTO event_accounts(account) VALUES ('reserve'), ('reserved') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS event_order_requests (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    request_key text NOT NULL,
    intent jsonb NOT NULL,
    stake bigint NOT NULL CHECK (stake > 0),
    reference_price numeric NOT NULL CHECK (reference_price > 0),
    feed_id bigint NOT NULL REFERENCES event_feeds(id),
    received_at timestamptz NOT NULL,
    eligible_at timestamptz NOT NULL,
    deadline_at timestamptz NOT NULL,
    order_id bigint REFERENCES event_orders(id),
    error_code text,
    decided_at timestamptz,
    exposure_rule_id bigint,
    UNIQUE (user_id, request_key),
    CHECK (order_id IS NULL OR error_code IS NULL)
);
CREATE INDEX IF NOT EXISTS event_order_requests_due ON event_order_requests(eligible_at,id)
    WHERE order_id IS NULL AND error_code IS NULL;
CREATE INDEX IF NOT EXISTS event_order_requests_user_time ON event_order_requests(user_id,received_at DESC);
CREATE INDEX IF NOT EXISTS event_order_requests_exposure_hit ON event_order_requests(id DESC) WHERE exposure_rule_id IS NOT NULL;

ALTER TABLE event_risk_policy DROP CONSTRAINT IF EXISTS event_risk_policy_check;
ALTER TABLE event_risk_policy
    ADD COLUMN IF NOT EXISTS window_seconds integer NOT NULL DEFAULT 900,
    ADD COLUMN IF NOT EXISTS order_limit integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS stake_limit bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS restricted_stake bigint NOT NULL DEFAULT 2000000,
    ADD COLUMN IF NOT EXISTS restricted_open integer NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS restriction_seconds integer NOT NULL DEFAULT 1800,
    ADD COLUMN IF NOT EXISTS repeat_action text NOT NULL DEFAULT 'pause',
    ADD COLUMN IF NOT EXISTS symbol text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS duration_seconds integer NOT NULL DEFAULT 0;
ALTER TABLE event_risk_flags
    ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'auto',
    ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'paused',
    ADD COLUMN IF NOT EXISTS max_stake bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_open integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS expires_at timestamptz,
    ADD COLUMN IF NOT EXISTS trigger_kind text NOT NULL DEFAULT 'settlement',
    ADD COLUMN IF NOT EXISTS trigger_detail text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS policy_revision bigint,
    ADD COLUMN IF NOT EXISTS request_metrics jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS event_risk_active_user_source ON event_risk_flags(user_id,source) WHERE released_at IS NULL;
DROP INDEX IF EXISTS event_risk_active_user;

CREATE TABLE IF NOT EXISTS event_risk_exposure (
    id bigserial PRIMARY KEY,
    symbol text NOT NULL REFERENCES event_assets(symbol),
    duration_seconds integer NOT NULL CHECK (duration_seconds >= 0),
    direction text NOT NULL CHECK (direction IN ('', 'up', 'down')),
    bucket_seconds integer NOT NULL CHECK (bucket_seconds >= 0),
    max_profit bigint NOT NULL CHECK (max_profit > 0),
    UNIQUE (symbol,duration_seconds,direction,bucket_seconds)
);
