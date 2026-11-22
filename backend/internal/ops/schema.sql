CREATE TABLE IF NOT EXISTS wallet_users (
    id bigserial PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    address text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (mode, address)
);

CREATE TABLE IF NOT EXISTS wallet_challenges (
    digest text PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    address text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_challenges_active ON wallet_challenges (mode, address, expires_at);

CREATE TABLE IF NOT EXISTS wallet_sessions (
    token_digest text PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    expires_at timestamptz NOT NULL
);
ALTER TABLE wallet_sessions ADD COLUMN IF NOT EXISTS site text NOT NULL DEFAULT 'trade';
CREATE INDEX IF NOT EXISTS wallet_sessions_expiry ON wallet_sessions(expires_at);

CREATE TABLE IF NOT EXISTS oidc_flows (
    handle_digest text PRIMARY KEY,
    state_digest text NOT NULL,
    nonce text NOT NULL,
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_sessions (
    token_digest text PRIMARY KEY,
    subject text NOT NULL,
    display_name text NOT NULL,
    csrf_token text NOT NULL,
    expires_at timestamptz NOT NULL
);
ALTER TABLE staff_sessions ADD COLUMN IF NOT EXISTS auth_scope text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS staff_sessions_subject ON staff_sessions(subject);

CREATE TABLE IF NOT EXISTS staff_roles (
    subject text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('', 'superadmin', 'support', 'operator', 'approver')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE staff_roles ADD COLUMN IF NOT EXISTS auth_scope text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS staff_credentials (
    subject text PRIMARY KEY REFERENCES staff_roles(subject),
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash bytea NOT NULL,
    totp_secret bytea NOT NULL,
    last_counter bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_invitations (
    token_digest text PRIMARY KEY,
    subject text NOT NULL UNIQUE,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    role text NOT NULL CHECK (role IN ('superadmin', 'support', 'operator', 'approver')),
    totp_secret bytea,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_auth_limits (
    bucket text PRIMARY KEY,
    attempts integer NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_login_challenges (
    token_digest text PRIMARY KEY,
    subject text NOT NULL REFERENCES staff_credentials(subject),
    auth_scope text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_login_challenges_subject ON staff_login_challenges(subject);

CREATE TABLE IF NOT EXISTS transfers (
    id bigserial PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES wallet_users(id),
    direction text NOT NULL CHECK (direction IN ('deposit', 'withdrawal')),
    external_id text NOT NULL,
    source_tx_hash text,
    core_nonce text,
    status text NOT NULL DEFAULT 'submitted' CHECK (status IN (
        'submitted', 'source_confirmed', 'bridging', 'credited', 'needs_review', 'failed'
    )),
    amount text,
    received_amount text,
    destination_tx_hash text,
    evidence jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    next_check_at timestamptz NOT NULL DEFAULT now(),
    attempt bigint NOT NULL DEFAULT 0,
    consecutive_errors integer NOT NULL DEFAULT 0,
    first_credited_at timestamptz,
    UNIQUE (user_id, direction, external_id),
    CHECK ((direction = 'deposit' AND source_tx_hash IS NOT NULL AND core_nonce IS NULL)
        OR (direction = 'withdrawal' AND core_nonce IS NOT NULL AND source_tx_hash IS NULL))
);
CREATE INDEX IF NOT EXISTS transfers_due ON transfers(next_check_at, id) WHERE status <> 'failed';
CREATE INDEX IF NOT EXISTS transfers_user_list ON transfers(user_id, id DESC);

CREATE TABLE IF NOT EXISTS transfer_notes (
    id bigserial PRIMARY KEY,
    transfer_id bigint NOT NULL REFERENCES transfers(id),
    subject text NOT NULL,
    note text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS config_revisions (
    id bigserial PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    revision integer NOT NULL,
    base_revision integer NOT NULL,
    status text NOT NULL CHECK (status IN ('draft', 'published', 'superseded')),
    deposit_enabled boolean NOT NULL,
    announcement text NOT NULL,
    fee_rate integer CHECK (fee_rate BETWEEN 1 AND 100),
    created_by text NOT NULL,
    approved_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz,
    UNIQUE (mode, revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_config ON config_revisions(mode) WHERE status = 'published';

CREATE TABLE IF NOT EXISTS audit_events (
    id bigserial PRIMARY KEY,
    subject text NOT NULL,
    action text NOT NULL,
    resource text NOT NULL,
    mode text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS announcements (
    id bigserial PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    title text NOT NULL,
    body text NOT NULL,
    revision bigint NOT NULL DEFAULT 1,
    published_title text,
    published_body text,
    published_event bigint,
    published_at timestamptz,
    withdrawn_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS announcements_public ON announcements (mode, published_event DESC)
    WHERE published_event IS NOT NULL AND withdrawn_at IS NULL;

CREATE TABLE IF NOT EXISTS inbox_messages (
    id bigserial PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    target_user_id bigint REFERENCES wallet_users(id),
    title text NOT NULL,
    body text NOT NULL,
    created_by text NOT NULL,
    request_key text NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (created_by, request_key)
);
CREATE INDEX IF NOT EXISTS inbox_audience ON inbox_messages(mode, target_user_id, id DESC);

CREATE TABLE IF NOT EXISTS notice_events (
    id bigserial PRIMARY KEY,
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    kind text NOT NULL CHECK (kind IN ('announcement', 'inbox')),
    inbox_id bigint REFERENCES inbox_messages(id),
    public_revision bigint,
    CHECK ((kind = 'inbox') = (inbox_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS notice_events_replay ON notice_events (mode, kind, id);
CREATE UNIQUE INDEX IF NOT EXISTS notice_events_public_revision ON notice_events (mode, public_revision DESC)
    WHERE kind = 'announcement';

CREATE TABLE IF NOT EXISTS public_push_versions (
    mode text NOT NULL CHECK (mode IN ('mainnet', 'testnet')),
    topic text NOT NULL CHECK (topic ~ '^[a-z][a-z0-9.-]{0,63}$'),
    version bigint NOT NULL CHECK (version > 0),
    PRIMARY KEY (mode, topic)
);

INSERT INTO public_push_versions (mode, topic, version)
    SELECT mode, 'announcements', max(public_revision)
    FROM notice_events WHERE kind = 'announcement' AND public_revision > 0 GROUP BY mode
    ON CONFLICT (mode, topic) DO UPDATE SET version = greatest(public_push_versions.version, excluded.version);
