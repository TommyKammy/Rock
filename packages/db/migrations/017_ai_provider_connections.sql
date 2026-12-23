-- 017: Rock AI gateway direct provider connections and assistant route/model/effort selection.
CREATE TABLE rock.ai_provider_connection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  provider text NOT NULL CHECK (provider IN ('openai', 'opencode', 'opencode_go', 'custom')),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 60),
  base_url text NOT NULL CHECK (char_length(base_url) BETWEEN 1 AND 512),
  api_key_cipher text NOT NULL,
  api_key_last4 text NOT NULL CHECK (char_length(api_key_last4) = 4),
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  models_fetched_at timestamptz,
  created_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, label),
  UNIQUE (tenant_id, id)
);
CREATE INDEX ai_provider_connection_tenant_idx ON rock.ai_provider_connection (tenant_id, created_at);
ALTER TABLE rock.ai_provider_connection ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_provider_connection FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

CREATE TABLE rock.ai_assistant_config (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  route text NOT NULL CHECK (route IN ('provider', 'litellm')),
  provider_id uuid,
  model text CHECK (model IS NULL OR char_length(model) BETWEEN 1 AND 128),
  effort text CHECK (effort IS NULL OR effort IN ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((route = 'provider' AND provider_id IS NOT NULL AND model IS NOT NULL) OR (route = 'litellm' AND provider_id IS NULL)),
  CONSTRAINT ai_assistant_config_provider_tenant_fk FOREIGN KEY (tenant_id, provider_id) REFERENCES rock.ai_provider_connection (tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE rock.ai_assistant_config ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.ai_assistant_config FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
