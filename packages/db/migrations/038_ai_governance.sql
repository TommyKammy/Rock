-- Phase D3: ADR-0006 real-data AI governance (approved routes, purpose policies, append-only usage ledger,
-- saved conversations & messages). Keeps all existing fail-closed external AI gates strictly intact.
CREATE TABLE IF NOT EXISTS rock.ai_approved_route (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  route_key text NOT NULL,
  provider text NOT NULL,
  endpoint_origin text NOT NULL,
  zdr_attested boolean NOT NULL DEFAULT false,
  approved_by uuid NOT NULL REFERENCES rock.app_user (id),
  expires_at timestamptz NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, route_key)
);

CREATE TABLE IF NOT EXISTS rock.ai_purpose_policy (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  purpose text NOT NULL CHECK (purpose IN ('deal_summary', 'next_action_draft', 'email_draft', 'qa_assistant')),
  allowed_fields text[] NOT NULL DEFAULT '{}'::text[],
  allow_free_text boolean NOT NULL DEFAULT false,
  max_tokens_per_req integer NOT NULL DEFAULT 2000 CHECK (max_tokens_per_req BETWEEN 1 AND 32000),
  daily_user_token_cap integer NOT NULL DEFAULT 20000 CHECK (daily_user_token_cap BETWEEN 0 AND 10000000),
  daily_tenant_token_cap integer NOT NULL DEFAULT 200000 CHECK (daily_tenant_token_cap BETWEEN 0 AND 100000000),
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, purpose)
);

CREATE TABLE IF NOT EXISTS rock.ai_usage_ledger (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  purpose text NOT NULL CHECK (purpose IN ('deal_summary', 'next_action_draft', 'email_draft', 'qa_assistant')),
  route_key text NOT NULL,
  model text NOT NULL DEFAULT '',
  prompt_tokens integer NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  estimated_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (estimated_cost_micro_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_usage_ledger_daily_idx
  ON rock.ai_usage_ledger (tenant_id, user_id, created_at DESC);

CREATE OR REPLACE FUNCTION rock.ai_usage_ledger_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ai_usage_ledger is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_ai_usage_ledger_immutable ON rock.ai_usage_ledger;
CREATE TRIGGER trg_ai_usage_ledger_immutable
  BEFORE UPDATE OR DELETE ON rock.ai_usage_ledger
  FOR EACH ROW EXECUTE FUNCTION rock.ai_usage_ledger_immutable();
DROP TRIGGER IF EXISTS trg_ai_usage_ledger_no_truncate ON rock.ai_usage_ledger;
CREATE TRIGGER trg_ai_usage_ledger_no_truncate
  BEFORE TRUNCATE ON rock.ai_usage_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION rock.ai_usage_ledger_immutable();

CREATE TABLE IF NOT EXISTS rock.ai_conversation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  purpose text NOT NULL CHECK (purpose IN ('deal_summary', 'next_action_draft', 'email_draft', 'qa_assistant')),
  route_key text NOT NULL,
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rock.ai_message (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  conversation_id uuid NOT NULL REFERENCES rock.ai_conversation (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content_redacted text NOT NULL DEFAULT '',
  token_count integer NOT NULL DEFAULT 0 CHECK (token_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_message_conv_idx
  ON rock.ai_message (tenant_id, conversation_id, created_at ASC);

ALTER TABLE rock.ai_approved_route ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.ai_approved_route;
CREATE POLICY tenant_isolation ON rock.ai_approved_route
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.ai_purpose_policy ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.ai_purpose_policy;
CREATE POLICY tenant_isolation ON rock.ai_purpose_policy
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.ai_usage_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.ai_usage_ledger;
CREATE POLICY tenant_isolation ON rock.ai_usage_ledger
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.ai_conversation ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.ai_conversation;
CREATE POLICY tenant_isolation ON rock.ai_conversation
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.ai_message ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.ai_message;
CREATE POLICY tenant_isolation ON rock.ai_message
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.ai_approved_route TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.ai_purpose_policy TO rock_app;
GRANT SELECT, INSERT ON rock.ai_usage_ledger TO rock_app;
GRANT USAGE, SELECT ON SEQUENCE rock.ai_usage_ledger_id_seq TO rock_app;
REVOKE UPDATE, DELETE, TRUNCATE ON rock.ai_usage_ledger FROM rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.ai_conversation TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.ai_message TO rock_app;
