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

-- Extend denial-audit existence check allowlist to include quote_approval_delivery (Issue #4 / #7).
CREATE OR REPLACE FUNCTION rock.record_exists_for_denial_audit(
  p_table text,
  p_id uuid,
  p_caller_tenant uuid,
  p_include_archived boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, rock
AS $$
DECLARE
  v_same boolean := false;
  v_other boolean := false;
  v_has_archived boolean := false;
  v_sql_same text;
  v_sql_other text;
BEGIN
  IF p_id IS NULL OR p_caller_tenant IS NULL THEN
    RETURN 'none';
  END IF;

  CASE p_table
    WHEN 'deal', 'account', 'contact', 'lead', 'task', 'quote', 'note_document', 'product' THEN
      v_has_archived := true;
    WHEN 'quote_approval', 'quote_approval_delivery', 'app_user', 'forecast_snapshot', 'webhook_endpoint', 'api_token' THEN
      v_has_archived := false;
    ELSE
      RETURN 'none';
  END CASE;

  IF v_has_archived AND NOT COALESCE(p_include_archived, false) THEN
    v_sql_same := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id = $2 AND archived_at IS NULL)', p_table);
    v_sql_other := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id <> $2 AND archived_at IS NULL)', p_table);
  ELSE
    v_sql_same := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id = $2)', p_table);
    v_sql_other := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id <> $2)', p_table);
  END IF;

  EXECUTE v_sql_same INTO v_same USING p_id, p_caller_tenant;
  IF v_same THEN
    RETURN 'same_tenant';
  END IF;

  EXECUTE v_sql_other INTO v_other USING p_id, p_caller_tenant;
  IF v_other THEN
    RETURN 'other_tenant';
  END IF;

  RETURN 'none';
END;
$$;

REVOKE ALL ON FUNCTION rock.record_exists_for_denial_audit(text, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rock.record_exists_for_denial_audit(text, uuid, uuid, boolean) TO rock_app;
