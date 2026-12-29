-- 050: ADR-0008 Stage 2 — AI worker /api/agent/v1 context & idempotency tables,
-- proposal origin_kind='agent' extension with lineage guards and split unique indexes,
-- monotonic trial stage guard, and column-level UPDATE restriction on ai_worker_control.
-- Adds 2 RLS-enabled tables (rock total: 87 -> 89, RLS: 82 -> 84, excluded: 5).

-- 1. Restrict rock_app UPDATE privileges on rock.ai_worker_control to stop/resume/end columns only.
--    stage, expires_at, singleton, tenant_id, and created_at cannot be modified by rock_app.
REVOKE UPDATE ON rock.ai_worker_control FROM rock_app;
GRANT UPDATE (
  stopped, stop_kind, stopped_at, stopped_by, stopped_by_label, stop_reason,
  resumed_at, resumed_by, resume_reason, incident_ref,
  ended_at, ended_by, end_reason, updated_at
) ON rock.ai_worker_control TO rock_app;

-- Add monotonic 1-step forward stage transition guard: 1 -> 2 -> 3 -> awaiting_report.
CREATE OR REPLACE FUNCTION rock.ai_worker_control_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old_ord integer;
  v_new_ord integer;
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
  IF NEW.stage IS DISTINCT FROM OLD.stage THEN
    v_old_ord := CASE OLD.stage WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 WHEN 'awaiting_report' THEN 4 ELSE 0 END;
    v_new_ord := CASE NEW.stage WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 WHEN 'awaiting_report' THEN 4 ELSE 0 END;
    IF v_old_ord = 0 OR v_new_ord <> v_old_ord + 1 THEN
      RAISE EXCEPTION 'rock.ai_worker_control stage must advance one step forward (% -> % rejected)', OLD.stage, NEW.stage
        USING ERRCODE = 'check_violation';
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

-- 2. Enable composite tenant-scoped foreign keys targeting rock.deal.
ALTER TABLE rock.deal
  ADD CONSTRAINT deal_tenant_id_id_key UNIQUE (tenant_id, id);

-- 3. Extend rock.ai_change_proposal for origin_kind='agent' (ADR-0008 §2.7).
DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'rock.ai_change_proposal'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ~ 'origin_kind\s*='
  LOOP
    EXECUTE format('ALTER TABLE rock.ai_change_proposal DROP CONSTRAINT %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE rock.ai_change_proposal
  ALTER COLUMN created_by DROP NOT NULL,
  ADD COLUMN ai_worker_id uuid,
  ADD CONSTRAINT ai_change_proposal_origin_kind_check CHECK (origin_kind IN ('rule', 'agent')),
  ADD CONSTRAINT ai_change_proposal_ai_worker_fk FOREIGN KEY (tenant_id, ai_worker_id) REFERENCES rock.ai_worker (tenant_id, id),
  ADD CONSTRAINT ai_change_proposal_origin_shape_check CHECK (
    (origin_kind = 'rule' AND created_by IS NOT NULL AND ai_worker_id IS NULL)
    OR (origin_kind = 'agent' AND created_by IS NULL AND ai_worker_id IS NOT NULL AND derived_from_id IS NULL)
    OR (origin_kind = 'agent' AND created_by IS NOT NULL AND ai_worker_id IS NOT NULL AND derived_from_id IS NOT NULL)
  );

-- Split unique open-proposal indexes so rule proposals and agent drafts never collide.
DROP INDEX rock.ai_change_proposal_one_open;
CREATE UNIQUE INDEX ai_change_proposal_one_open_rule
  ON rock.ai_change_proposal (tenant_id, created_by, target_id, effect_kind)
  WHERE status = 'open' AND origin_kind = 'rule';
CREATE UNIQUE INDEX ai_change_proposal_one_open_agent
  ON rock.ai_change_proposal (tenant_id, target_id, effect_kind)
  WHERE status = 'open' AND origin_kind = 'agent';
CREATE INDEX ai_change_proposal_agent_cooldown_idx
  ON rock.ai_change_proposal (tenant_id, target_id, effect_kind, status, decided_at DESC, applied_at DESC)
  WHERE origin_kind = 'agent';

-- Preserve all migration 020 protections and add ai_worker_id immutability.
CREATE OR REPLACE FUNCTION rock.ai_change_proposal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rock.ai_change_proposal rows are immutable; DELETE rejected' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.target_type IS DISTINCT FROM OLD.target_type OR NEW.target_id IS DISTINCT FROM OLD.target_id
     OR NEW.effect_kind IS DISTINCT FROM OLD.effect_kind OR NEW.base_version IS DISTINCT FROM OLD.base_version
     OR NEW.field_names IS DISTINCT FROM OLD.field_names OR NEW.generator IS DISTINCT FROM OLD.generator
     OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR NEW.derived_from_id IS DISTINCT FROM OLD.derived_from_id
     OR NEW.human_edited_fields IS DISTINCT FROM OLD.human_edited_fields OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.ai_worker_id IS DISTINCT FROM OLD.ai_worker_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'rock.ai_change_proposal immutable columns cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (OLD.status = 'open' AND NEW.status IN ('applied', 'rejected', 'expired', 'conflict', 'superseded')) THEN
      RAISE EXCEPTION 'rock.ai_change_proposal invalid state transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.status <> 'open' THEN
    IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.applied_at IS DISTINCT FROM OLD.applied_at OR NEW.applied_by IS DISTINCT FROM OLD.applied_by
       OR NEW.retention_until IS DISTINCT FROM OLD.retention_until OR NEW.decision_reason_code IS DISTINCT FROM OLD.decision_reason_code THEN
      RAISE EXCEPTION 'rock.ai_change_proposal terminal decision and retention columns cannot be changed' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.updated_at IS DISTINCT FROM OLD.updated_at AND NOT (OLD.payload_purged_at IS NULL AND NEW.payload_purged_at IS NOT NULL) THEN
      RAISE EXCEPTION 'rock.ai_change_proposal updated_at cannot change after a terminal decision except on payload purge' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NEW.status = 'applied' THEN
    IF NEW.applied_at IS NULL OR NEW.applied_by IS NULL THEN
      RAISE EXCEPTION 'rock.ai_change_proposal applied status requires applied_at and applied_by' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.applied_at IS NOT NULL OR NEW.applied_by IS NOT NULL THEN
      RAISE EXCEPTION 'rock.ai_change_proposal applied_at/applied_by are only allowed when applied' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF (NEW.base_values IS DISTINCT FROM OLD.base_values OR NEW.proposed_values IS DISTINCT FROM OLD.proposed_values OR NEW.evidence IS DISTINCT FROM OLD.evidence) THEN
    IF NOT (OLD.payload_purged_at IS NULL AND NEW.payload_purged_at IS NOT NULL
            AND NEW.base_values IS NULL AND NEW.proposed_values IS NULL AND NEW.evidence IS NULL
            AND OLD.status IN ('applied', 'rejected', 'expired', 'conflict', 'superseded')) THEN
      RAISE EXCEPTION 'rock.ai_change_proposal payload is immutable except when purging a non-open proposal' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF OLD.payload_purged_at IS NULL AND NEW.payload_purged_at IS NOT NULL
     AND (NEW.base_values IS NOT NULL OR NEW.proposed_values IS NOT NULL OR NEW.evidence IS NOT NULL) THEN
    RAISE EXCEPTION 'rock.ai_change_proposal payload_purged_at requires purging all three payload columns' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.payload_purged_at IS NOT NULL AND NEW.payload_purged_at IS DISTINCT FROM OLD.payload_purged_at THEN
    RAISE EXCEPTION 'rock.ai_change_proposal payload_purged_at cannot be changed after purging' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- Enforce parent-child consistency for human revisions of both rule and agent proposals (ADR-0008 §2.7).
CREATE FUNCTION rock.ai_change_proposal_lineage_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_parent rock.ai_change_proposal%ROWTYPE;
BEGIN
  IF NEW.derived_from_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT p.* INTO v_parent
    FROM rock.ai_change_proposal p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.derived_from_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'parent proposal % not found in tenant', NEW.derived_from_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.origin_kind IS DISTINCT FROM v_parent.origin_kind
     OR NEW.target_type IS DISTINCT FROM v_parent.target_type
     OR NEW.target_id IS DISTINCT FROM v_parent.target_id
     OR NEW.effect_kind IS DISTINCT FROM v_parent.effect_kind
     OR NEW.base_version IS DISTINCT FROM v_parent.base_version
     OR NEW.expires_at IS DISTINCT FROM v_parent.expires_at
     OR NEW.ai_worker_id IS DISTINCT FROM v_parent.ai_worker_id THEN
    RAISE EXCEPTION 'derived proposal must match parent origin_kind, target, effect_kind, base_version, expires_at, and ai_worker_id'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.origin_kind = 'agent' AND v_parent.payload_purged_at IS NULL AND NEW.payload_purged_at IS NULL THEN
    IF NEW.evidence->'contextId' IS DISTINCT FROM v_parent.evidence->'contextId'
       OR NEW.evidence->'fingerprint' IS DISTINCT FROM v_parent.evidence->'fingerprint'
       OR NEW.evidence->'readAt' IS DISTINCT FROM v_parent.evidence->'readAt'
       OR NEW.evidence->'returnedRefs' IS DISTINCT FROM v_parent.evidence->'returnedRefs'
       OR NEW.evidence->'citedRefs' IS DISTINCT FROM v_parent.evidence->'citedRefs' THEN
      RAISE EXCEPTION 'derived agent proposal must preserve parent evidence metadata'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_change_proposal_lineage_check
  BEFORE INSERT ON rock.ai_change_proposal
  FOR EACH ROW EXECUTE FUNCTION rock.ai_change_proposal_lineage_guard();

-- 4. Context snapshots returned to the AI worker (ADR-0008 §2.6). Never stores document/activity bodies.
CREATE TABLE rock.ai_worker_context (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  ai_worker_id uuid NOT NULL,
  deal_id uuid NOT NULL,
  deal_owner_id uuid NOT NULL,
  deal_version integer NOT NULL CHECK (deal_version >= 1),
  read_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  returned_docs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(returned_docs) = 'array'),
  returned_activities jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(returned_activities) = 'array'),
  docs_truncated boolean NOT NULL DEFAULT false,
  activities_truncated boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CHECK (expires_at > read_at),
  FOREIGN KEY (tenant_id, ai_worker_id) REFERENCES rock.ai_worker (tenant_id, id),
  FOREIGN KEY (tenant_id, deal_id) REFERENCES rock.deal (tenant_id, id),
  FOREIGN KEY (tenant_id, deal_owner_id) REFERENCES rock.app_user (tenant_id, id)
);
CREATE INDEX ai_worker_context_expiry_idx
  ON rock.ai_worker_context (tenant_id, expires_at);
CREATE INDEX ai_worker_context_worker_deal_idx
  ON rock.ai_worker_context (tenant_id, ai_worker_id, deal_id, read_at DESC);
ALTER TABLE rock.ai_worker_context ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_context FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_context FROM rock_app;
GRANT SELECT, INSERT, DELETE ON rock.ai_worker_context TO rock_app;

-- 5. Worker-scoped idempotency ledger for draft submissions (ADR-0008 §2.7).
--    Persists across token rotation and expires/deletes together with the proposal payload purge.
CREATE TABLE rock.ai_worker_idempotency (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  ai_worker_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation = 'draft.submit'),
  idempotency_key_hash text NOT NULL CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  proposal_id uuid NOT NULL,
  deal_id uuid NOT NULL,
  response_status integer NOT NULL CHECK (response_status BETWEEN 200 AND 299),
  initial_proposal_status text NOT NULL CHECK (initial_proposal_status IN ('open')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, ai_worker_id, operation, idempotency_key_hash),
  FOREIGN KEY (tenant_id, ai_worker_id) REFERENCES rock.ai_worker (tenant_id, id),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES rock.ai_change_proposal (tenant_id, id),
  FOREIGN KEY (tenant_id, deal_id) REFERENCES rock.deal (tenant_id, id)
);
CREATE INDEX ai_worker_idempotency_proposal_idx
  ON rock.ai_worker_idempotency (tenant_id, proposal_id);
ALTER TABLE rock.ai_worker_idempotency ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_worker_idempotency FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_worker_idempotency FROM rock_app;
GRANT SELECT, INSERT, DELETE ON rock.ai_worker_idempotency TO rock_app;

COMMENT ON TABLE rock.ai_worker_context IS 'ADR-0008 §2.6: context IDs and fingerprints returned to the AI worker (never stores document/activity bodies).';
COMMENT ON TABLE rock.ai_worker_idempotency IS 'ADR-0008 §2.7: AI-worker-scoped draft submit idempotency ledger purged together with proposal payloads.';
