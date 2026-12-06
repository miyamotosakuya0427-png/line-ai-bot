BEGIN;

DROP TRIGGER IF EXISTS market_data_audit_no_truncate ON market_data_audit_events;
CREATE TRIGGER market_data_audit_no_truncate
BEFORE TRUNCATE ON market_data_audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION reject_market_audit_mutation();

INSERT INTO schema_migrations(version)
VALUES ('005')
ON CONFLICT (version) DO NOTHING;

COMMIT;
