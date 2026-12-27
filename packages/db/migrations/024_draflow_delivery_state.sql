-- Issue #7: Persist Draflow approval delivery & cancellation state in PostgreSQL.
-- Rock remains the system of record for quotes and approvals; this table tracks
-- outbound coordination attempts to Draflow so failures, ambiguous outcomes,
-- and safe idempotent retries survive process restarts.

CREATE TABLE rock.quote_approval_delivery (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid        NOT NULL REFERENCES rock.tenant(id),
  approval_id     uuid        NOT NULL REFERENCES rock.quote_approval(id) ON DELETE CASCADE,
  quote_id        uuid        NOT NULL REFERENCES rock.quote(id) ON DELETE CASCADE,
  kind            text        NOT NULL CHECK (kind IN ('decision', 'cancel')),
  decision        text        CHECK (decision IS NULL OR decision IN ('approved', 'rejected')),
  run_id          text,
  event_id        text        NOT NULL,
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'unknown')),
  attempt_seq     bigint      NOT NULL DEFAULT 0,
  attempts        integer     NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  delivered_at    timestamptz,
  last_error_code text,
  last_error_id   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_id, kind),
  CHECK ((kind = 'decision' AND decision IS NOT NULL) OR (kind = 'cancel' AND decision IS NULL))
);

CREATE INDEX quote_approval_delivery_open_idx
  ON rock.quote_approval_delivery (tenant_id, status, updated_at)
  WHERE status <> 'delivered';

ALTER TABLE rock.quote_approval_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE rock.quote_approval_delivery FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON rock.quote_approval_delivery;
CREATE POLICY tenant_isolation ON rock.quote_approval_delivery
  USING (tenant_id = NULLIF(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.quote_approval_delivery TO rock_app;
