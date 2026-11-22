CREATE TABLE event_partner_policy (
    id integer PRIMARY KEY CHECK (id = 1),
    revision bigint NOT NULL DEFAULT 1,
    enabled boolean NOT NULL DEFAULT false,
    daily_limit bigint NOT NULL DEFAULT 50000000 CHECK (daily_limit BETWEEN 1 AND 200000000),
    customer_limit bigint NOT NULL DEFAULT 1000000 CHECK (customer_limit BETWEEN 1 AND 5000000 AND customer_limit <= daily_limit)
);
INSERT INTO event_partner_policy(id) VALUES (1);

CREATE TABLE event_partners (
    user_id bigint PRIMARY KEY REFERENCES wallet_users(id),
    parent_id bigint REFERENCES event_partners(user_id),
    code text NOT NULL UNIQUE,
    depth integer NOT NULL CHECK (depth BETWEEN 1 AND 3),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','rejected','suspended')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((parent_id IS NULL) = (depth = 1)),
    CHECK (parent_id IS NULL OR parent_id <> user_id)
);
CREATE INDEX event_partners_parent ON event_partners(parent_id,user_id);

CREATE TABLE event_partner_referrals (
    customer_id bigint PRIMARY KEY REFERENCES wallet_users(id),
    partner_id bigint NOT NULL REFERENCES event_partners(user_id),
    bound_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '90 days'),
    CHECK (customer_id <> partner_id)
);
CREATE INDEX event_partner_referrals_parent ON event_partner_referrals(partner_id,customer_id);

CREATE TABLE event_partner_accruals (
    order_id bigint NOT NULL REFERENCES event_orders(id),
    customer_id bigint NOT NULL REFERENCES event_partner_referrals(customer_id),
    partner_id bigint NOT NULL REFERENCES event_partners(user_id),
    level integer NOT NULL CHECK (level BETWEEN 1 AND 3),
    amount bigint NOT NULL CHECK (amount > 0),
    budget_day date NOT NULL,
    state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','earned','released','credited')),
    earned_at timestamptz,
    journal_id bigint UNIQUE REFERENCES event_journals(id),
    CHECK ((state IN ('earned','credited')) = (earned_at IS NOT NULL)),
    CHECK ((state = 'credited') = (journal_id IS NOT NULL)),
    PRIMARY KEY (order_id,level),
    UNIQUE (order_id,partner_id)
);
CREATE INDEX event_partner_accruals_agent ON event_partner_accruals(partner_id,order_id DESC);
CREATE INDEX event_partner_accruals_budget ON event_partner_accruals(budget_day,customer_id) WHERE state <> 'released';
CREATE INDEX event_partner_accruals_due ON event_partner_accruals(earned_at,order_id,level) WHERE state = 'earned';

CREATE TABLE event_partner_treasury (
    id integer PRIMARY KEY CHECK (id = 1),
    address text NOT NULL UNIQUE
);

ALTER TABLE event_journals DROP CONSTRAINT event_journals_kind_check,
    ADD CONSTRAINT event_journals_kind_check CHECK (kind IN ('seed','credit','to_event','to_funding','order','settlement',
        'cash_deposit','cash_reserve','cash_unallocated','cash_withdrawal','cash_payment','cash_release',
        'partner_funding','partner_credit'));
INSERT INTO event_accounts(account) VALUES ('partner_budget'),('partner_locked');
