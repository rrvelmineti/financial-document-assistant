-- The append-only trigger in 001 fires per row, so it never sees TRUNCATE, which empties the table without
-- touching a row. Block it with a statement-level trigger that raises the same error. (The on-chain anchors
-- would still expose a truncated log, but it should not be one statement away.)
DROP TRIGGER IF EXISTS audit_records_no_truncate ON audit_records;
CREATE TRIGGER audit_records_no_truncate BEFORE TRUNCATE ON audit_records
    FOR EACH STATEMENT EXECUTE FUNCTION audit_records_append_only();
