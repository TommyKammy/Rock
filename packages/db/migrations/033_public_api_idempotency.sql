-- Phase C2: Idempotency-Key persistence for write-capable Public API v1.
CREATE TABLE IF NOT EXISTS rock.api_idempotency_key (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  token_id uuid NOT NULL REFERENCES rock.api_token (id) ON DELETE CASCADE,
  method text NOT NULL,
  path text NOT NULL,
  key_hash text NOT NULL,
  request_hash text NOT NULL,
  status_code integer NOT NULL,
  response_json jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, token_id, method, path, key_hash)
);

CREATE INDEX IF NOT EXISTS api_idempotency_key_expiry
  ON rock.api_idempotency_key (expires_at);

ALTER TABLE rock.api_idempotency_key ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.api_idempotency_key;
CREATE POLICY tenant_isolation ON rock.api_idempotency_key
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.api_idempotency_key TO rock_app;
