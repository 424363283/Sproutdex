INSERT INTO event_accounts(account) VALUES ('issuance') ON CONFLICT DO NOTHING;
WITH seed AS (
    INSERT INTO event_journals(kind) VALUES ('seed') ON CONFLICT DO NOTHING RETURNING id
), issued AS (
    INSERT INTO event_postings(journal_id, debit, credit, amount)
    SELECT id, 'issuance', 'reserve', 100000000000 FROM seed RETURNING amount
)
UPDATE event_accounts SET balance = balance + CASE account WHEN 'reserve' THEN issued.amount ELSE -issued.amount END
FROM issued WHERE account IN ('issuance', 'reserve');
