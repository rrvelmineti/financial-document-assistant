-- Private audit records (v2): record_json holds only the public half (id, time, verdict, billable, settlement
-- status, transaction and a commitment); the full record lives in private_json = canonical_json({salt, record}),
-- with sha256(private_json) as the commitment. receipt_sha256 is the SHA-256 of the token returned to the payer,
-- so it can open its own record. Neither column is part of the chain. v1 rows keep both NULL.
ALTER TABLE audit_records ADD COLUMN IF NOT EXISTS private_json   TEXT;
ALTER TABLE audit_records ADD COLUMN IF NOT EXISTS receipt_sha256 CHAR(64);
