-- Append-only, hash-chained audit log: one row per paid-route request (EU AI Act Article 12 style).
-- record_json holds the canonical JSON of the record exactly as it was hashed;
-- record_hash = sha256(prev_hash || record_json), so editing or removing any row breaks the chain.
CREATE TABLE IF NOT EXISTS audit_records (
    seq               BIGSERIAL PRIMARY KEY,
    id                UUID        NOT NULL UNIQUE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    status            TEXT        NOT NULL,      -- engine verdict: answered | unverified | not_found | no_ai | error | engine_error
    billable          BOOLEAN     NOT NULL,
    settlement_status TEXT        NOT NULL,      -- settled | not_charged | settle_failed | not_attempted | unknown
    payer             TEXT,
    transaction       TEXT,
    record_json       TEXT        NOT NULL,
    prev_hash         CHAR(64)    NOT NULL,
    record_hash       CHAR(64)    NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS audit_records_payer_idx ON audit_records (payer);

CREATE OR REPLACE FUNCTION audit_records_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_records is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_records_no_change ON audit_records;
CREATE TRIGGER audit_records_no_change BEFORE UPDATE OR DELETE ON audit_records
    FOR EACH ROW EXECUTE FUNCTION audit_records_append_only();
