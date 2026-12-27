-- Step 0: Foundation hardening
-- 1) Automation rule scope ('tenant' | 'team') so non-admin rules never exceed creator visibility.
-- 2) Per-channel egress policy registry ('public_api' | 'webhook' | 'external_sync' | 'surf') decoupled from AI/MCP gates.

ALTER TABLE rock.automation_rule
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'team'
  CHECK (scope IN ('tenant', 'team'));

-- Existing rules created by tenant admins retain tenant-wide scope; manager-created rules become team-scoped.
UPDATE rock.automation_rule r
   SET scope = 'tenant'
  FROM rock.app_user u
  JOIN rock.sales_role sr ON sr.id = u.role_id AND sr.tenant_id = u.tenant_id
 WHERE u.id = r.created_by
   AND u.tenant_id = r.tenant_id
   AND sr.is_admin = true;

CREATE TABLE IF NOT EXISTS rock.egress_channel_policy (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  channel text NOT NULL CHECK (channel IN ('public_api', 'webhook', 'external_sync', 'surf')),
  enabled boolean NOT NULL DEFAULT false,
  allowed_hosts text[] NOT NULL DEFAULT '{}'::text[],
  allowed_fields text[] NOT NULL DEFAULT '{}'::text[],
  owner_user_id uuid REFERENCES rock.app_user (id),
  purpose text NOT NULL DEFAULT '',
  expires_at timestamptz,
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel)
);

ALTER TABLE rock.egress_channel_policy ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.egress_channel_policy;
CREATE POLICY tenant_isolation ON rock.egress_channel_policy
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.egress_channel_policy TO rock_app;
