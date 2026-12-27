-- Phase D1: Dynamic sharing (deal teams & cross-team sharing rules) alongside PostgreSQL RLS.
CREATE TABLE IF NOT EXISTS rock.deal_team_member (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid NOT NULL REFERENCES rock.deal (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  role text NOT NULL CHECK (role IN ('co_owner', 'support', 'viewer')),
  access_level text NOT NULL CHECK (access_level IN ('read', 'write')),
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, deal_id, user_id)
);

CREATE INDEX IF NOT EXISTS deal_team_member_user_idx
  ON rock.deal_team_member (tenant_id, user_id, deal_id);

CREATE TABLE IF NOT EXISTS rock.sharing_rule (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  source_owner_id uuid REFERENCES rock.app_user (id),
  target_user_id uuid REFERENCES rock.app_user (id),
  target_role_id uuid REFERENCES rock.sales_role (id),
  access_level text NOT NULL CHECK (access_level IN ('read', 'write')),
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (target_user_id IS NOT NULL OR target_role_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS sharing_rule_lookup_idx
  ON rock.sharing_rule (tenant_id)
  WHERE enabled;

ALTER TABLE rock.deal_team_member ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.deal_team_member;
CREATE POLICY tenant_isolation ON rock.deal_team_member
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.sharing_rule ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.sharing_rule;
CREATE POLICY tenant_isolation ON rock.sharing_rule
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.deal_team_member TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.sharing_rule TO rock_app;
