-- 007: Outbound webhook endpoints and per-event delivery tracking (separate from the internal outbox).
CREATE TABLE rock.webhook_endpoint (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  url text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 2048),
  secret text NOT NULL,
  events jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_endpoint_tenant ON rock.webhook_endpoint (tenant_id, created_at);
CREATE TABLE rock.webhook_delivery (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  endpoint_id uuid NOT NULL REFERENCES rock.webhook_endpoint (id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  response_status integer,
  last_error text,
  next_attempt_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_delivery_due ON rock.webhook_delivery (tenant_id, status, next_attempt_at, id);
CREATE INDEX webhook_delivery_endpoint ON rock.webhook_delivery (endpoint_id, created_at DESC);
ALTER TABLE rock.webhook_endpoint ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.webhook_endpoint FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
ALTER TABLE rock.webhook_delivery ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.webhook_delivery FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
