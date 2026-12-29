-- 049: ADR-0008 Stage 1 — AI worker separate principal, control row, assignments, usage buckets,
-- incident reference ledger, audit columns, and cross-tenant SECURITY DEFINER trial gate reader.
-- Adds 5 RLS-enabled tables (rock total: 82 -> 87, RLS: 77 -> 82, excluded: 5).

-- Enable composite tenant-scoped foreign keys targeting rock.app_user.
ALTER TABLE rock.app_user
  ADD CONSTRAINT app_user_tenant_id_id_key UNIQUE (tenant_id, id);

-- 1. Append-only ledger of PO-INC approval references used to resume AI worker incident stops (ADR-0008 Q8).
CREATE TABLE rock.ai_worker_incident_ref (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  incident_ref text NOT NULL CHECK (incident_ref ~ '^PO-INC-[0-9]{8}-(0[1-9]|[1-9][0-9])$'),
  used_by uuid NOT NULL,
  used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, incident_ref),
  FOREIGN KEY (tenant_id, used_by) REFERENCES rock.app_user (tenant_id, id)
);
ALTER TABLE rock.ai_worker_incident_ref ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_incident_ref FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_incident_ref FROM rock_app;
GRANT SELECT, INSERT ON rock.ai_worker_incident_ref TO rock_app;

CREATE FUNCTION rock.ai_worker_incident_ref_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rock.ai_worker_incident_ref is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER ai_worker_incident_ref_no_update_delete
  BEFORE UPDATE OR DELETE ON rock.ai_worker_incident_ref
  FOR EACH ROW EXECUTE FUNCTION rock.ai_worker_incident_ref_append_only();
CREATE TRIGGER ai_worker_incident_ref_no_truncate
  BEFORE TRUNCATE ON rock.ai_worker_incident_ref
  FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_worker_incident_ref_append_only();

-- 2. Singleton trial control row per database. Created ONLY by the owner-role init CLI (rock_app has no INSERT).
CREATE TABLE rock.ai_worker_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
  tenant_id uuid NOT NULL UNIQUE REFERENCES rock.tenant (id),
  stage text NOT NULL DEFAULT '1' CHECK (stage IN ('1', '2', '3', 'awaiting_report')),
  expires_at timestamptz NOT NULL CHECK (expires_at <= timestamptz '2027-04-01 00:00:00+09:00'),
  stopped boolean NOT NULL DEFAULT false,
  stop_kind text CHECK (stop_kind IS NULL OR stop_kind IN ('normal', 'incident')),
  stopped_at timestamptz,
  stopped_by uuid,
  stopped_by_label text,
  stop_reason text,
  resumed_at timestamptz,
  resumed_by uuid,
  resume_reason text,
  incident_ref text CHECK (incident_ref IS NULL OR incident_ref ~ '^PO-INC-[0-9]{8}-(0[1-9]|[1-9][0-9])$'),
  ended_at timestamptz,
  ended_by uuid,
  end_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ai_worker_control_stop_consistency CHECK (
    (stopped = false AND stop_kind IS NULL) OR (stopped = true AND stop_kind IS NOT NULL)
  ),
  FOREIGN KEY (tenant_id, stopped_by) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, resumed_by) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, ended_by) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, incident_ref) REFERENCES rock.ai_worker_incident_ref (tenant_id, incident_ref)
);
ALTER TABLE rock.ai_worker_control ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_control FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_control FROM rock_app;
GRANT SELECT, UPDATE ON rock.ai_worker_control TO rock_app;

CREATE FUNCTION rock.ai_worker_control_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'rock.ai_worker_control rows cannot be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'rock.ai_worker_control identity columns cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.ended_at IS NOT NULL THEN
    IF NEW.ended_at IS DISTINCT FROM OLD.ended_at
       OR NEW.ended_by IS DISTINCT FROM OLD.ended_by
       OR NEW.end_reason IS DISTINCT FROM OLD.end_reason
       OR NEW.stage IS DISTINCT FROM OLD.stage
       OR (NEW.stopped = false AND OLD.stopped = true) THEN
      RAISE EXCEPTION 'ended AI worker trial cannot be reversed or resumed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.stopped = true AND OLD.stop_kind = 'incident' THEN
    IF NEW.stopped = true AND NEW.stop_kind IS DISTINCT FROM 'incident' THEN
      RAISE EXCEPTION 'incident stop cannot be downgraded to a normal stop' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.stopped = false THEN
      IF NEW.stop_kind IS NOT NULL THEN
        RAISE EXCEPTION 'resuming an incident stop must clear stop_kind' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.resumed_by IS NULL THEN
        RAISE EXCEPTION 'resuming an incident stop requires resumed_by' USING ERRCODE = 'check_violation';
      END IF;
      IF OLD.stopped_by IS NOT NULL AND NEW.resumed_by = OLD.stopped_by THEN
        RAISE EXCEPTION 'incident stop must be resumed by a different admin' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.incident_ref IS NULL OR NOT EXISTS (
        SELECT 1 FROM rock.ai_worker_incident_ref r
        WHERE r.tenant_id = NEW.tenant_id AND r.incident_ref = NEW.incident_ref
      ) THEN
        RAISE EXCEPTION 'resuming an incident stop requires a recorded PO approval reference' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_worker_control_guard_update
  BEFORE UPDATE ON rock.ai_worker_control
  FOR EACH ROW EXECUTE FUNCTION rock.ai_worker_control_guard();
CREATE TRIGGER ai_worker_control_no_delete
  BEFORE DELETE ON rock.ai_worker_control
  FOR EACH ROW EXECUTE FUNCTION rock.ai_worker_control_guard();
CREATE TRIGGER ai_worker_control_no_truncate
  BEFORE TRUNCATE ON rock.ai_worker_control
  FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_worker_control_guard();

-- 3. AI worker principal table (strictly separate from rock.app_user).
CREATE TABLE rock.ai_worker (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  role_name text NOT NULL DEFAULT 'stalled_deal_drafter' CHECK (role_name = 'stalled_deal_drafter'),
  sponsor_user_id uuid NOT NULL,
  fallback_sponsor_user_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  registered_expires_at timestamptz NOT NULL,
  token_id uuid,
  token_hash text,
  token_expires_at timestamptz,
  token_revoked_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CONSTRAINT ai_worker_token_tuple_check CHECK (
    (token_hash IS NULL AND token_id IS NULL AND token_expires_at IS NULL)
    OR (token_hash IS NOT NULL AND token_id IS NOT NULL AND token_expires_at IS NOT NULL)
  ),
  CONSTRAINT ai_worker_token_expiry_check CHECK (
    token_expires_at IS NULL OR token_revoked_at IS NOT NULL OR token_expires_at < registered_expires_at
  ),
  FOREIGN KEY (tenant_id, sponsor_user_id) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, fallback_sponsor_user_id) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES rock.app_user (tenant_id, id)
);
CREATE UNIQUE INDEX ai_worker_single_active_idx
  ON rock.ai_worker ((true)) WHERE status = 'active';
CREATE UNIQUE INDEX ai_worker_single_active_token_idx
  ON rock.ai_worker ((true)) WHERE token_hash IS NOT NULL AND token_revoked_at IS NULL;
CREATE UNIQUE INDEX ai_worker_token_hash_idx
  ON rock.ai_worker (token_hash) WHERE token_hash IS NOT NULL;
ALTER TABLE rock.ai_worker ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker FROM rock_app;
GRANT SELECT, INSERT, UPDATE ON rock.ai_worker TO rock_app;

-- 4. Sales reps explicitly assigned to the AI worker (never inherits sponsor's hierarchy).
CREATE TABLE rock.ai_worker_assignment (
  tenant_id uuid NOT NULL,
  ai_worker_id uuid NOT NULL,
  sales_user_id uuid NOT NULL,
  assigned_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, ai_worker_id, sales_user_id),
  FOREIGN KEY (tenant_id, ai_worker_id) REFERENCES rock.ai_worker (tenant_id, id),
  FOREIGN KEY (tenant_id, sales_user_id) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_by) REFERENCES rock.app_user (tenant_id, id)
);
ALTER TABLE rock.ai_worker_assignment ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_assignment FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_assignment FROM rock_app;
GRANT SELECT, INSERT, DELETE ON rock.ai_worker_assignment TO rock_app;

-- 5. Usage counters attached to the trial (persist across AI worker re-registrations).
CREATE TABLE rock.ai_worker_usage (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  bucket_kind text NOT NULL CHECK (bucket_kind IN ('minute', 'day_list', 'day_context', 'day_submit', 'day_status')),
  bucket_key text NOT NULL CHECK (char_length(bucket_key) BETWEEN 1 AND 32),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, bucket_kind, bucket_key)
);
ALTER TABLE rock.ai_worker_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_usage FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_usage FROM rock_app;
GRANT SELECT, INSERT, UPDATE ON rock.ai_worker_usage TO rock_app;

-- 6. Audit columns for AI worker attribution (keeps existing append-only triggers and grants intact).
ALTER TABLE rock.audit_event
  ADD COLUMN ai_worker_id uuid,
  ADD COLUMN run_id text CHECK (run_id IS NULL OR (char_length(run_id) BETWEEN 1 AND 128 AND run_id ~ '^[A-Za-z0-9._:-]+$')),
  ADD CONSTRAINT audit_event_ai_worker_fk FOREIGN KEY (tenant_id, ai_worker_id) REFERENCES rock.ai_worker (tenant_id, id);
CREATE INDEX audit_event_ai_worker_idx
  ON rock.audit_event (tenant_id, ai_worker_id, occurred_at DESC)
  WHERE ai_worker_id IS NOT NULL;

-- 7. Cross-tenant SECURITY DEFINER gate status reader so rule apply checks cannot be hidden by RLS.
-- Locks the singleton control row FOR SHARE inside the caller's transaction and returns only minimal gate fields.
CREATE OR REPLACE FUNCTION rock.ai_worker_trial_gate_status()
RETURNS TABLE (
  has_control boolean,
  tenant_id uuid,
  stage text,
  expires_at timestamptz,
  stopped boolean,
  stop_kind text,
  ended_at timestamptz,
  db_now timestamptz
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, rock
AS $$
DECLARE
  v_row rock.ai_worker_control%ROWTYPE;
BEGIN
  SELECT c.* INTO v_row
    FROM rock.ai_worker_control c
   WHERE c.singleton = true
   FOR SHARE;
  IF FOUND THEN
    RETURN QUERY SELECT
      true,
      v_row.tenant_id,
      v_row.stage,
      v_row.expires_at,
      v_row.stopped,
      v_row.stop_kind,
      v_row.ended_at,
      clock_timestamp();
  ELSE
    RETURN QUERY SELECT
      false,
      NULL::uuid,
      NULL::text,
      NULL::timestamptz,
      NULL::boolean,
      NULL::text,
      NULL::timestamptz,
      clock_timestamp();
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION rock.ai_worker_trial_gate_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rock.ai_worker_trial_gate_status() TO rock_app;

-- Non-locking cross-tenant existence check so non-trial DBs never acquire ai_environment_control locks (ADR-0008 P2-03).
CREATE FUNCTION rock.ai_worker_has_control()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, rock
AS $$
  SELECT EXISTS (SELECT 1 FROM rock.ai_worker_control WHERE singleton = true);
$$;
REVOKE ALL ON FUNCTION rock.ai_worker_has_control() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rock.ai_worker_has_control() TO rock_app;

COMMENT ON TABLE rock.ai_worker_control IS 'ADR-0008: singleton trial control row (created only by owner-role init CLI).';
COMMENT ON TABLE rock.ai_worker IS 'ADR-0008: AI worker principal separate from rock.app_user.';
COMMENT ON TABLE rock.ai_worker_assignment IS 'ADR-0008: explicit sales-rep assignment for AI worker deal scope.';
COMMENT ON TABLE rock.ai_worker_usage IS 'ADR-0008: trial-scoped rate/daily usage counters persisting across re-registration.';
COMMENT ON TABLE rock.ai_worker_incident_ref IS 'ADR-0008 Q8: append-only ledger of PO-INC approval references used to resume AI worker incident stops.';
