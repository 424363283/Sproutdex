CREATE TABLE IF NOT EXISTS event_rules (
    revision bigint PRIMARY KEY CHECK (revision > 0),
    settings jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO event_rules (revision, settings)
SELECT 1, jsonb_build_object('enabled', true, 'maxOpen', 3, 'markets',
    jsonb_agg(jsonb_build_object('symbol', symbol, 'seconds', seconds, 'profitBps', 8500,
        'minAmount', '1', 'maxAmount', '100', 'enabled', true) ORDER BY symbol, seconds))
FROM unnest(ARRAY['BTC', 'ETH']) AS symbol
CROSS JOIN unnest(ARRAY[60, 180, 300, 600]) AS seconds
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
    symbol text NOT NULL CHECK (symbol IN ('BTC', 'ETH')),
    price numeric NOT NULL CHECK (price > 0),
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS event_prices_time ON event_prices(symbol, observed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS event_prices_expiry ON event_prices(observed_at);

CREATE TABLE IF NOT EXISTS event_orders (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    revision bigint NOT NULL REFERENCES event_rules(revision),
    symbol text NOT NULL CHECK (symbol IN ('BTC', 'ETH')),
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
CREATE INDEX IF NOT EXISTS event_orders_due ON event_orders(next_attempt_at, id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_open_symbol ON event_orders(symbol, expires_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_user_open ON event_orders(user_id, expires_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS event_orders_user_history ON event_orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS event_orders_entry_sample ON event_orders(entry_sample);
CREATE INDEX IF NOT EXISTS event_orders_close_sample ON event_orders(close_sample) WHERE close_sample IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_orders_next_sample ON event_orders(next_sample) WHERE next_sample IS NOT NULL;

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

INSERT INTO event_accounts(account) VALUES ('issuance'), ('reserve'), ('reserved') ON CONFLICT DO NOTHING;
WITH seed AS (
    INSERT INTO event_journals(kind) VALUES ('seed') ON CONFLICT DO NOTHING RETURNING id
), issued AS (
    INSERT INTO event_postings(journal_id, debit, credit, amount)
    SELECT id, 'issuance', 'reserve', 100000000000 FROM seed RETURNING amount
)
UPDATE event_accounts SET balance = balance + CASE account WHEN 'reserve' THEN issued.amount ELSE -issued.amount END
FROM issued WHERE account IN ('issuance', 'reserve');
