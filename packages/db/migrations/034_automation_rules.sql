-- Phase C3: No-code rule automation (cel-js) and multi-step quote approval columns.
CREATE TABLE IF NOT EXISTS rock.automation_rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  trigger_event text NOT NULL CHECK (trigger_event IN ('deal.created', 'deal.stage_changed', 'opportunity.closed_won', 'deal.updated', 'quote.approval_requested')),
  condition_cel text NOT NULL DEFAULT 'true',
  actions_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(actions_json) = 'array'),
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS automation_rule_lookup
  ON rock.automation_rule (tenant_id, trigger_event)
  WHERE enabled;

CREATE TABLE IF NOT EXISTS rock.automation_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  rule_id uuid NOT NULL REFERENCES rock.automation_rule (id) ON DELETE CASCADE,
  event_id bigint NOT NULL,
  depth integer NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 2),
  status text NOT NULL CHECK (status IN ('matched', 'skipped', 'failed')),
  actions_executed integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, rule_id, event_id)
);

CREATE INDEX IF NOT EXISTS automation_run_recent
  ON rock.automation_run (tenant_id, created_at DESC);

ALTER TABLE rock.automation_rule ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.automation_rule;
CREATE POLICY tenant_isolation ON rock.automation_rule
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.automation_run ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.automation_run;
CREATE POLICY tenant_isolation ON rock.automation_run
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.automation_rule TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.automation_run TO rock_app;

-- Multi-step approval columns (default 1-step preserves full backwards compatibility).
ALTER TABLE rock.quote_approval
  ADD COLUMN IF NOT EXISTS step_no integer NOT NULL DEFAULT 1 CHECK (step_no >= 1),
  ADD COLUMN IF NOT EXISTS total_steps integer NOT NULL DEFAULT 1 CHECK (total_steps >= 1),
  ADD COLUMN IF NOT EXISTS step1_decided_by uuid REFERENCES rock.app_user (id);
