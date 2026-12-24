-- 019: ADR-0007 saved AI change proposals — stage 1 schema and DB guardrails.
-- Stage 1 exposes proposal generation/preview/reject/revise/purge only; no apply API is mounted yet.
-- Synthetic data only until the stage gates in ADR-0007 v3 are satisfied.

CREATE TABLE rock.ai_change_proposal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  target_type text NOT NULL DEFAULT 'deal' CHECK (target_type = 'deal'),
  target_id uuid NOT NULL REFERENCES rock.deal (id),
  effect_kind text NOT NULL CHECK (effect_kind IN ('deal.update', 'task.create')),
  base_version integer NOT NULL CHECK (base_version >= 1),
  base_values jsonb CHECK (base_values IS NULL OR jsonb_typeof(base_values) = 'object'),
  proposed_values jsonb CHECK (proposed_values IS NULL OR jsonb_typeof(proposed_values) = 'object'),
  evidence jsonb CHECK (evidence IS NULL OR jsonb_typeof(evidence) = 'object'),
  field_names text[] NOT NULL CHECK (cardinality(field_names) >= 1),
  generator jsonb NOT NULL CHECK (jsonb_typeof(generator) = 'object'),
  origin_kind text NOT NULL DEFAULT 'rule' CHECK (origin_kind = 'rule'),
  derived_from_id uuid,
  human_edited_fields text[] NOT NULL DEFAULT '{}' CHECK (human_edited_fields <@ field_names),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'rejected', 'expired', 'conflict', 'superseded')),
  decision_reason_code text,
  expires_at timestamptz NOT NULL,
  payload_purged_at timestamptz,
  retention_until timestamptz,
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES rock.app_user (id),
  decided_at timestamptz,
  applied_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, derived_from_id) REFERENCES rock.ai_change_proposal (tenant_id, id),
  CHECK ((status = 'rejected' AND decision_reason_code IN ('HUMAN_REJECTED', 'REGENERATED')) OR (status <> 'rejected' AND decision_reason_code IS NULL)),
  CHECK (status IN ('open', 'superseded') OR retention_until IS NOT NULL),
  CHECK (payload_purged_at IS NULL OR status <> 'open'),
  CHECK (payload_purged_at IS NOT NULL OR (base_values IS NOT NULL AND proposed_values IS NOT NULL AND evidence IS NOT NULL))
);
CREATE UNIQUE INDEX ai_change_proposal_one_open
  ON rock.ai_change_proposal (tenant_id, created_by, target_id, effect_kind) WHERE status = 'open';
CREATE INDEX ai_change_proposal_target ON rock.ai_change_proposal (tenant_id, target_id, created_by, created_at DESC);
CREATE INDEX ai_change_proposal_retention ON rock.ai_change_proposal (tenant_id, status, retention_until) WHERE payload_purged_at IS NULL;

CREATE TABLE rock.ai_proposal_apply (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  proposal_id uuid NOT NULL,
  applied_by uuid NOT NULL REFERENCES rock.app_user (id),
  applied_at timestamptz NOT NULL DEFAULT now(),
  base_version integer NOT NULL CHECK (base_version >= 1),
  result_version integer,
  result_ref uuid,
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  human_edited_fields text[] NOT NULL DEFAULT '{}',
  stale_evidence_applied boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, proposal_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, proposal_id) REFERENCES rock.ai_change_proposal (tenant_id, id)
);

CREATE TABLE rock.ai_proposal_control (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  enabled boolean NOT NULL DEFAULT false,
  updated_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  reason_code text CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$')
);

-- Explicit RLS: the loop in 003 only covered tables that existed when it ran.
ALTER TABLE rock.ai_change_proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE rock.ai_proposal_apply ENABLE ROW LEVEL SECURITY;
ALTER TABLE rock.ai_proposal_control ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_change_proposal FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
CREATE POLICY tenant_isolation ON rock.ai_proposal_apply FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
CREATE POLICY tenant_isolation ON rock.ai_proposal_control FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

-- Least privilege: 003's default privileges would otherwise grant DELETE/UPDATE broadly on these new tables.
REVOKE ALL ON rock.ai_change_proposal, rock.ai_proposal_apply, rock.ai_proposal_control FROM rock_app;
GRANT SELECT, INSERT, UPDATE ON rock.ai_change_proposal TO rock_app;
GRANT SELECT, INSERT ON rock.ai_proposal_apply TO rock_app;
GRANT SELECT, INSERT, UPDATE ON rock.ai_proposal_control TO rock_app;

-- Append-only apply records, even for the table owner.
CREATE FUNCTION rock.ai_proposal_apply_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rock.ai_proposal_apply is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER ai_proposal_apply_no_update_delete BEFORE UPDATE OR DELETE ON rock.ai_proposal_apply FOR EACH ROW EXECUTE FUNCTION rock.ai_proposal_apply_append_only();
CREATE TRIGGER ai_proposal_apply_no_truncate BEFORE TRUNCATE ON rock.ai_proposal_apply FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_proposal_apply_append_only();

-- Proposal rows are never deleted. Immutable columns, state transitions and payload purging are enforced even for the owner.
CREATE FUNCTION rock.ai_change_proposal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'rock.ai_change_proposal immutable columns cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (OLD.status = 'open' AND NEW.status IN ('applied', 'rejected', 'expired', 'conflict', 'superseded')) THEN
      RAISE EXCEPTION 'rock.ai_change_proposal invalid state transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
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
CREATE TRIGGER ai_change_proposal_guard_update BEFORE UPDATE ON rock.ai_change_proposal FOR EACH ROW EXECUTE FUNCTION rock.ai_change_proposal_guard();
CREATE FUNCTION rock.ai_change_proposal_reject_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rock.ai_change_proposal rows are immutable; DELETE/TRUNCATE rejected' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER ai_change_proposal_no_delete BEFORE DELETE ON rock.ai_change_proposal FOR EACH ROW EXECUTE FUNCTION rock.ai_change_proposal_reject_delete();
CREATE TRIGGER ai_change_proposal_no_truncate BEFORE TRUNCATE ON rock.ai_change_proposal FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_change_proposal_reject_delete();

COMMENT ON TABLE rock.ai_change_proposal IS 'ADR-0007 saved, inert proposals. Values never alter business tables until a human applies them in a later stage.';
COMMENT ON TABLE rock.ai_proposal_apply IS 'ADR-0007 append-only apply ledger; one row per proposal. Not written in stage 1.';
COMMENT ON TABLE rock.ai_proposal_control IS 'Per-tenant proposal control. Default disabled; env flag ROCK_P0_3_PROPOSALS_ENABLED is also required for generation/revision/apply.';
