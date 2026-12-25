-- 020: ADR-0007 WP3 — terminal immutability, applied actor/time, stop kinds, incident reference ledger.
-- D33/D36/D42: normal vs incident stops, no incident->normal downgrade, append-only used PO-INC references.

ALTER TABLE rock.ai_change_proposal
  ADD COLUMN applied_by uuid REFERENCES rock.app_user (id);

ALTER TABLE rock.ai_proposal_control
  ADD COLUMN stop_kind text CHECK (stop_kind IS NULL OR stop_kind IN ('normal', 'incident')),
  ADD COLUMN stopped_at timestamptz,
  ADD COLUMN stopped_by uuid REFERENCES rock.app_user (id),
  ADD COLUMN incident_ref text CHECK (incident_ref IS NULL OR incident_ref ~ '^PO-INC-[0-9]{8}-(0[1-9]|[1-9][0-9])$');

CREATE TABLE rock.ai_proposal_incident_ref (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  incident_ref text NOT NULL CHECK (incident_ref ~ '^PO-INC-[0-9]{8}-(0[1-9]|[1-9][0-9])$'),
  used_by uuid NOT NULL REFERENCES rock.app_user (id),
  used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, incident_ref)
);
ALTER TABLE rock.ai_proposal_incident_ref ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_proposal_incident_ref FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
REVOKE ALL ON rock.ai_proposal_incident_ref FROM rock_app;
GRANT SELECT, INSERT ON rock.ai_proposal_incident_ref TO rock_app;

CREATE FUNCTION rock.ai_proposal_incident_ref_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rock.ai_proposal_incident_ref is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER ai_proposal_incident_ref_no_update_delete BEFORE UPDATE OR DELETE ON rock.ai_proposal_incident_ref FOR EACH ROW EXECUTE FUNCTION rock.ai_proposal_incident_ref_append_only();
CREATE TRIGGER ai_proposal_incident_ref_no_truncate BEFORE TRUNCATE ON rock.ai_proposal_incident_ref FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_proposal_incident_ref_append_only();

ALTER TABLE rock.ai_proposal_control
  ADD CONSTRAINT ai_proposal_control_incident_ref_fk FOREIGN KEY (tenant_id, incident_ref)
  REFERENCES rock.ai_proposal_incident_ref (tenant_id, incident_ref);

CREATE OR REPLACE FUNCTION rock.ai_proposal_control_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rock.ai_proposal_control rows cannot be deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.stop_kind = 'incident' AND NEW.enabled THEN
    RAISE EXCEPTION 'an incident stop cannot be enabled without an approved resume' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.enabled = false AND OLD.stop_kind = 'incident' THEN
    IF NEW.enabled = false AND NEW.stop_kind IS DISTINCT FROM 'incident' THEN
      RAISE EXCEPTION 'incident stop cannot be downgraded to a normal stop' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.enabled = true THEN
      IF NEW.stop_kind IS NOT NULL THEN
        RAISE EXCEPTION 'resuming an incident stop must clear stop_kind' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.incident_ref IS NULL OR NOT EXISTS (SELECT 1 FROM rock.ai_proposal_incident_ref r WHERE r.tenant_id = NEW.tenant_id AND r.incident_ref = NEW.incident_ref) THEN
        RAISE EXCEPTION 'resuming an incident stop requires a recorded PO approval reference' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_proposal_control_guard_update BEFORE UPDATE ON rock.ai_proposal_control FOR EACH ROW EXECUTE FUNCTION rock.ai_proposal_control_guard();
CREATE TRIGGER ai_proposal_control_no_delete BEFORE DELETE ON rock.ai_proposal_control FOR EACH ROW EXECUTE FUNCTION rock.ai_proposal_control_guard();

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

COMMENT ON TABLE rock.ai_proposal_incident_ref IS 'ADR-0007 D33/D42: append-only ledger of used PO-INC approval references per tenant.';
COMMENT ON COLUMN rock.ai_change_proposal.applied_by IS 'ADR-0007 WP3: required actor together with applied_at when status=applied (applied_at uses transaction now(), see ADR 2.5).';
