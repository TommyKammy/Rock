-- 053: ADR-0009 Stage 1 — Deal summary synthetic-only trial control, permit, manifest,
-- nanodollar reservation, and separable verification-hash tables.
-- Adds 5 RLS-enabled tables and 2 columns on rock.ai_provider_connection for QA isolation.
-- rock.audit_event stays strictly append-only and never stores activity/deal SHA-256 hashes.

ALTER TABLE rock.ai_provider_connection
  ADD COLUMN IF NOT EXISTS purpose_scope text NOT NULL DEFAULT 'general'
    CHECK (purpose_scope IN ('general', 'deal_summary_trial'));

ALTER TABLE rock.ai_provider_connection
  ADD COLUMN IF NOT EXISTS key_version integer NOT NULL DEFAULT 1
    CHECK (key_version >= 1);

ALTER TABLE rock.ai_provider_connection
  ADD COLUMN IF NOT EXISTS project_id text
    CHECK (project_id IS NULL OR char_length(btrim(project_id)) BETWEEN 1 AND 128);

-- 1. Singleton trial control row per database. Created ONLY by the owner-role init CLI (rock_app has no INSERT/DELETE).
CREATE TABLE rock.deal_summary_trial_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton = true),
  trial_id text NOT NULL CHECK (char_length(btrim(trial_id)) BETWEEN 1 AND 80),
  target_db_name text NOT NULL CHECK (char_length(btrim(target_db_name)) BETWEEN 1 AND 128),
  tenant_id uuid NOT NULL UNIQUE REFERENCES rock.tenant (id),
  approver text NOT NULL CHECK (char_length(btrim(approver)) BETWEEN 1 AND 200),
  stage text NOT NULL DEFAULT '1' CHECK (stage IN ('1', '2', '3', 'ended')),
  dataset_version text NOT NULL CHECK (char_length(btrim(dataset_version)) BETWEEN 1 AND 80),
  evaluator_user_id uuid,
  po_user_id uuid,
  selected_model text CHECK (selected_model IS NULL OR selected_model IN ('gpt-6.1-terra', 'gpt-6-luna')),
  reasoning_effort text NOT NULL DEFAULT 'medium' CHECK (reasoning_effort IN ('low', 'medium', 'high')),
  stage3_allowed_deal_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  stage3_attack_retest_passed boolean NOT NULL DEFAULT false,
  started_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  stopped boolean NOT NULL DEFAULT false,
  stop_reason text,
  carryover_nano_usd bigint NOT NULL DEFAULT 0 CHECK (carryover_nano_usd >= 0),
  budget_cap_nano_usd bigint NOT NULL DEFAULT 20000000000 CHECK (budget_cap_nano_usd > 0 AND budget_cap_nano_usd <= 20000000000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, evaluator_user_id) REFERENCES rock.app_user (tenant_id, id),
  FOREIGN KEY (tenant_id, po_user_id) REFERENCES rock.app_user (tenant_id, id),
  CONSTRAINT deal_summary_trial_ended_consistency CHECK (
    (stage = 'ended' AND ended_at IS NOT NULL) OR (stage <> 'ended' AND ended_at IS NULL)
  ),
  CONSTRAINT deal_summary_trial_stage3_limit CHECK (
    coalesce(array_length(stage3_allowed_deal_ids, 1), 0) <= 5
  ),
  CONSTRAINT deal_summary_trial_expiry_cap CHECK (
    (stage = '1' AND (started_at IS NULL OR (expires_at IS NOT NULL AND expires_at <= started_at + interval '30 days')))
    OR (stage IN ('2', '3', 'ended') AND started_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at <= started_at + interval '30 days')
  )
);
ALTER TABLE rock.deal_summary_trial_control ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.deal_summary_trial_control FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.deal_summary_trial_control FROM rock_app;
-- Least privilege (P1-07): stage transitions, expiry, and approval columns are owner-only.
GRANT SELECT, UPDATE (stopped, stop_reason, updated_at) ON rock.deal_summary_trial_control TO rock_app;

CREATE FUNCTION rock.deal_summary_trial_control_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'rock.deal_summary_trial_control rows cannot be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.singleton IS DISTINCT FROM OLD.singleton
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.trial_id IS DISTINCT FROM OLD.trial_id
     OR NEW.target_db_name IS DISTINCT FROM OLD.target_db_name THEN
    RAISE EXCEPTION 'rock.deal_summary_trial_control identity columns cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.stage = 'ended' AND (NEW.stage IS DISTINCT FROM 'ended' OR NEW.ended_at IS DISTINCT FROM OLD.ended_at) THEN
    RAISE EXCEPTION 'ended deal summary trial cannot be reversed' USING ERRCODE = 'check_violation';
  END IF;
  -- Monotonic stage transitions: 1 -> 2 -> 3 -> ended (or directly to ended).
  IF NEW.stage IS DISTINCT FROM OLD.stage THEN
    IF NOT (
      (OLD.stage = '1' AND NEW.stage IN ('2', 'ended'))
      OR (OLD.stage = '2' AND NEW.stage IN ('3', 'ended'))
      OR (OLD.stage = '3' AND NEW.stage = 'ended')
    ) THEN
      RAISE EXCEPTION 'invalid deal summary trial stage transition: % -> %', OLD.stage, NEW.stage USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- started_at cannot be altered once set (P1-07).
  IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'deal summary trial started_at cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  -- rock_app may only trigger stops, never resume (P1-07).
  IF current_user = 'rock_app' AND OLD.stopped = true AND NEW.stopped = false THEN
    RAISE EXCEPTION 'rock_app cannot resume a stopped deal summary trial' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_user = 'rock_app' AND OLD.stopped = false AND NEW.stopped = false THEN
    RAISE EXCEPTION 'rock_app may only update trial control to stop' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Trial expiry cannot be extended once set.
  IF OLD.expires_at IS NOT NULL AND (NEW.expires_at IS NULL OR NEW.expires_at > OLD.expires_at) THEN
    RAISE EXCEPTION 'deal summary trial expiry cannot be extended' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deal_summary_trial_control_guard_update
  BEFORE UPDATE ON rock.deal_summary_trial_control
  FOR EACH ROW EXECUTE FUNCTION rock.deal_summary_trial_control_guard();
CREATE TRIGGER deal_summary_trial_control_no_delete
  BEFORE DELETE ON rock.deal_summary_trial_control
  FOR EACH ROW EXECUTE FUNCTION rock.deal_summary_trial_control_guard();
CREATE TRIGGER deal_summary_trial_control_no_truncate
  BEFORE TRUNCATE ON rock.deal_summary_trial_control
  FOR EACH STATEMENT EXECUTE FUNCTION rock.deal_summary_trial_control_guard();

-- 2. Dedicated non-ZDR synthetic-only trial permit (kept strictly separate from rock.ai_approved_route).
CREATE TABLE rock.deal_summary_trial_permit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  trial_id text NOT NULL CHECK (char_length(btrim(trial_id)) BETWEEN 1 AND 80),
  purpose text NOT NULL DEFAULT 'deal_summary' CHECK (purpose = 'deal_summary'),
  provider text NOT NULL DEFAULT 'openai' CHECK (provider = 'openai'),
  connection_id uuid NOT NULL,
  project_id text NOT NULL CHECK (char_length(btrim(project_id)) BETWEEN 1 AND 128),
  key_id text NOT NULL CHECK (char_length(btrim(key_id)) BETWEEN 1 AND 128),
  key_version integer NOT NULL CHECK (key_version >= 1),
  endpoint_url text NOT NULL DEFAULT 'https://api.openai.com/v1/responses'
    CHECK (endpoint_url = 'https://api.openai.com/v1/responses'),
  allowed_models text[] NOT NULL CHECK (
    array_length(allowed_models, 1) >= 1
    AND allowed_models <@ ARRAY['gpt-6.1-terra', 'gpt-6-luna']::text[]
  ),
  zdr_attested boolean NOT NULL DEFAULT false CHECK (zdr_attested = false),
  retention_terms text NOT NULL CHECK (retention_terms = 'openai-abuse-monitoring-max-30d'),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  stopped boolean NOT NULL DEFAULT false,
  permit_version integer NOT NULL DEFAULT 1 CHECK (permit_version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES rock.ai_provider_connection (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES rock.app_user (tenant_id, id)
);
CREATE INDEX deal_summary_trial_permit_conn_idx
  ON rock.deal_summary_trial_permit (tenant_id, connection_id);
ALTER TABLE rock.deal_summary_trial_permit ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.deal_summary_trial_permit FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.deal_summary_trial_permit FROM rock_app;
-- Least privilege (P1-07): permit creation/approval is owner-only; runtime may only revoke (stop).
GRANT SELECT, UPDATE (stopped, updated_at) ON rock.deal_summary_trial_permit TO rock_app;

-- 3. Approved synthetic dataset manifest (exact version + content hash per sendable record/deal).
CREATE TABLE rock.deal_summary_manifest (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  trial_id text NOT NULL CHECK (char_length(btrim(trial_id)) BETWEEN 1 AND 80),
  dataset_version text NOT NULL CHECK (char_length(btrim(dataset_version)) BETWEEN 1 AND 80),
  entity_type text NOT NULL CHECK (entity_type IN ('deal', 'note_document', 'deal_event')),
  deal_id uuid NOT NULL,
  entity_id text NOT NULL CHECK (char_length(btrim(entity_id)) BETWEEN 1 AND 64),
  expected_version integer CHECK (expected_version IS NULL OR expected_version >= 1),
  expected_event_kind text,
  expected_event_ts timestamptz,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, trial_id, dataset_version, entity_type, entity_id)
);
CREATE INDEX deal_summary_manifest_deal_idx
  ON rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, deal_id);
ALTER TABLE rock.deal_summary_manifest ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.deal_summary_manifest FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.deal_summary_manifest FROM rock_app;
-- Least privilege (P1-07): approved dataset manifest is read-only to rock_app.
GRANT SELECT ON rock.deal_summary_manifest TO rock_app;

-- 4. Persistent reservation & exact integer nanodollar settlement table (strictly serialized via trial_control FOR UPDATE).
CREATE TABLE rock.deal_summary_reservation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  trial_id text NOT NULL CHECK (char_length(btrim(trial_id)) BETWEEN 1 AND 80),
  request_id uuid NOT NULL UNIQUE,
  user_id uuid NOT NULL,
  deal_id uuid NOT NULL,
  purpose text NOT NULL DEFAULT 'deal_summary' CHECK (purpose = 'deal_summary'),
  model text NOT NULL CHECK (model IN ('gpt-6.1-terra', 'gpt-6-luna')),
  status text NOT NULL CHECK (status IN ('reserved', 'settled', 'unknown', 'cancelled_before_send')),
  quota_jst_date date NOT NULL,
  reserved_tokens integer NOT NULL CHECK (reserved_tokens > 0),
  reserved_nano_usd bigint NOT NULL CHECK (reserved_nano_usd > 0),
  actual_input_tokens integer CHECK (actual_input_tokens IS NULL OR actual_input_tokens >= 0),
  actual_output_tokens integer CHECK (actual_output_tokens IS NULL OR actual_output_tokens >= 0),
  actual_nano_usd bigint CHECK (actual_nano_usd IS NULL OR actual_nano_usd >= 0),
  usage_ledger_id bigint UNIQUE REFERENCES rock.ai_usage_ledger (id),
  owner_instance_id text NOT NULL CHECK (char_length(btrim(owner_instance_id)) BETWEEN 1 AND 128),
  expires_at timestamptz NOT NULL,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES rock.app_user (tenant_id, id)
);
CREATE INDEX deal_summary_reservation_status_idx
  ON rock.deal_summary_reservation (tenant_id, trial_id, status, quota_jst_date);
ALTER TABLE rock.deal_summary_reservation ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.deal_summary_reservation FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.deal_summary_reservation FROM rock_app;
GRANT SELECT, INSERT, UPDATE ON rock.deal_summary_reservation TO rock_app;

-- 5. Separable trial-only verification hash table (RLS-protected, deletable within ended_at + 30 days).
-- Keeps rock.audit_event strictly append-only without storing activity/deal content hashes inside it.
CREATE TABLE rock.deal_summary_verification (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  trial_id text NOT NULL CHECK (char_length(btrim(trial_id)) BETWEEN 1 AND 80),
  request_id uuid NOT NULL UNIQUE,
  reservation_id uuid REFERENCES rock.deal_summary_reservation (id) ON DELETE SET NULL,
  deal_id uuid NOT NULL,
  deal_fields_sha256 text NOT NULL CHECK (deal_fields_sha256 ~ '^[0-9a-f]{64}$'),
  record_hashes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delete_after timestamptz
);
CREATE INDEX deal_summary_verification_trial_idx
  ON rock.deal_summary_verification (tenant_id, trial_id, delete_after);
ALTER TABLE rock.deal_summary_verification ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.deal_summary_verification FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.deal_summary_verification FROM rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.deal_summary_verification TO rock_app;

-- Automatically set verification hash deletion deadline to ended_at + 30 days when trial ends (P2-05).
CREATE FUNCTION rock.deal_summary_trial_set_delete_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.stage IS DISTINCT FROM 'ended' AND NEW.stage = 'ended' AND NEW.ended_at IS NOT NULL THEN
    UPDATE rock.deal_summary_verification
       SET delete_after = NEW.ended_at + interval '30 days'
     WHERE tenant_id = NEW.tenant_id
       AND trial_id = NEW.trial_id
       AND (delete_after IS NULL OR delete_after > NEW.ended_at + interval '30 days');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deal_summary_trial_control_set_delete_after
  AFTER UPDATE ON rock.deal_summary_trial_control
  FOR EACH ROW EXECUTE FUNCTION rock.deal_summary_trial_set_delete_after();
