CREATE TABLE IF NOT EXISTS event_custody (
    id integer PRIMARY KEY CHECK (id = 1),
    network text NOT NULL,
    address text NOT NULL,
    treasury text NOT NULL,
    token text NOT NULL,
    max_transfer bigint NOT NULL,
    max_custody bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    cursor_ms bigint NOT NULL DEFAULT 0,
    nonce bigint NOT NULL DEFAULT 0,
    checked_at timestamptz,
    healthy boolean NOT NULL DEFAULT false,
    observed bigint NOT NULL DEFAULT 0
);
ALTER TABLE event_accounts DROP CONSTRAINT IF EXISTS event_accounts_check,
    ADD CONSTRAINT event_accounts_check CHECK (account <> 'issuance' AND (balance >= 0 OR account = 'chain_clearing'));
ALTER TABLE event_journals DROP CONSTRAINT IF EXISTS event_journals_kind_check,
    ADD CONSTRAINT event_journals_kind_check CHECK (kind IN ('to_event', 'to_funding', 'order', 'settlement',
        'cash_deposit', 'cash_reserve', 'cash_unallocated', 'cash_withdrawal', 'cash_payment', 'cash_release'));
INSERT INTO event_accounts(account) VALUES ('chain_clearing'), ('unallocated') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS event_cash_requests (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    request_key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('deposit','withdrawal')),
    amount bigint NOT NULL CHECK (amount > 0),
    state text NOT NULL CHECK (state IN ('pending','prepared','approved','confirmed','rejected')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    prepared_by text,
    approved_by text,
    approved_at timestamptz,
    nonce bigint UNIQUE,
    hash text UNIQUE,
    UNIQUE (user_id, kind, request_key)
);
CREATE INDEX IF NOT EXISTS event_cash_user ON event_cash_requests(user_id,id DESC);
CREATE INDEX IF NOT EXISTS event_cash_requests_pending ON event_cash_requests(user_id,amount,created_at)
    WHERE kind='deposit' AND state='pending';
CREATE INDEX IF NOT EXISTS event_cash_awaiting_payout ON event_cash_requests(id)
    WHERE kind='withdrawal' AND state IN ('pending','prepared','approved');

CREATE TABLE IF NOT EXISTS event_cash_receipts (
    hash text PRIMARY KEY,
    observed_ms bigint NOT NULL,
    nonce bigint NOT NULL,
    sender text NOT NULL,
    recipient text NOT NULL,
    amount bigint NOT NULL CHECK (amount > 0),
    effect text NOT NULL DEFAULT 'unmatched' CHECK (effect IN ('unmatched','deposit','reserve','unallocated','withdrawal')),
    journal_id bigint UNIQUE REFERENCES event_journals(id)
);
CREATE INDEX IF NOT EXISTS event_cash_receipts_unmatched ON event_cash_receipts(observed_ms)
    WHERE effect='unmatched';

CREATE TABLE IF NOT EXISTS event_cash_audit (
    id bigserial PRIMARY KEY,
    subject text NOT NULL,
    action text NOT NULL,
    resource text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE TRIGGER event_cash_audit_append_only BEFORE UPDATE OR DELETE ON event_cash_audit
    FOR EACH ROW EXECUTE FUNCTION event_ledger_append_only();
