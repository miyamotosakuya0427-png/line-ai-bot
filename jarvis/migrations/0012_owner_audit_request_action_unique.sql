-- ONE JARVIS Stage 12 follow-up: idempotency for attributable Owner audit actions.
-- This is additive. Existing Migration 0011 is intentionally unchanged.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM jarvis.owner_audit_events
    WHERE request_id IS NOT NULL
    GROUP BY request_id, action
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'owner audit request/action duplicates exist; reconcile before applying 0012'
      USING ERRCODE = '23505';
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS owner_audit_events_request_action_unique
  ON jarvis.owner_audit_events(request_id, action)
  WHERE request_id IS NOT NULL;

INSERT INTO jarvis.schema_migrations(version)
VALUES ('0012_owner_audit_request_action_unique')
ON CONFLICT (version) DO NOTHING;
