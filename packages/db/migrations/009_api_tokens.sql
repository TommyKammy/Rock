-- 009: Read-only API tokens for MCP/agent access. Tokens inherit the linked user's role and visibility; only hashes are stored.
CREATE TABLE rock.api_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  token_hash text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  scopes jsonb NOT NULL DEFAULT '["mcp:read"]'::jsonb,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_token_tenant ON rock.api_token (tenant_id, created_at DESC);
ALTER TABLE rock.api_token ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.api_token FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
