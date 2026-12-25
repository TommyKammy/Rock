-- 021: ADR-0007 WP3/M3 — enforce the applied actor/time correspondence for every INSERT and UPDATE, not only the trigger path.
ALTER TABLE rock.ai_change_proposal
  ADD CONSTRAINT ai_change_proposal_applied_actor_time_check
  CHECK (CASE WHEN status = 'applied' THEN applied_at IS NOT NULL AND applied_by IS NOT NULL ELSE applied_at IS NULL AND applied_by IS NULL END);
COMMENT ON CONSTRAINT ai_change_proposal_applied_actor_time_check ON rock.ai_change_proposal IS 'ADR-0007 M3: applied iff both applied_at and applied_by are set.';
