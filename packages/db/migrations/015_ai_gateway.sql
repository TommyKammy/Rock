-- 015: Per-tenant LiteLLM-compatible AI gateway connection settings. The admin key is encrypted at rest (AES-256-GCM in the server); virtual keys stay in LiteLLM.
CREATE TABLE rock.ai_gateway_settings (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  base_url text NOT NULL CHECK (char_length(base_url) BETWEEN 1 AND 512),
  admin_key_cipher text,
  admin_key_last4 text,
  monthly_budget_usd numeric(12,4) CHECK (monthly_budget_usd IS NULL OR (monthly_budget_usd >= 0 AND monthly_budget_usd <= 1000000)),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE rock.ai_gateway_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_gateway_settings FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
