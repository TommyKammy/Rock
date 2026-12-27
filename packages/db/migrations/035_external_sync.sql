-- Phase C4: Opt-in Google Workspace / Microsoft 365 email & calendar sync connector.
-- Tokens are stored AES-256-GCM encrypted in token_encrypted and never returned in API responses.
CREATE TABLE IF NOT EXISTS rock.external_sync_connection (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  account_email text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  token_encrypted text,
  sync_cursor text,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, provider)
);

CREATE TABLE IF NOT EXISTS rock.synced_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  connection_id uuid NOT NULL REFERENCES rock.external_sync_connection (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  external_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email', 'calendar')),
  subject text NOT NULL DEFAULT '',
  snippet text NOT NULL DEFAULT '',
  participants_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(participants_json) = 'array'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  recorded_deal_id uuid REFERENCES rock.deal (id) ON DELETE SET NULL,
  recorded_event_id bigint,
  recorded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, connection_id, external_id)
);

CREATE INDEX IF NOT EXISTS synced_activity_user_recent
  ON rock.synced_activity (tenant_id, user_id, occurred_at DESC);

ALTER TABLE rock.external_sync_connection ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.external_sync_connection;
CREATE POLICY tenant_isolation ON rock.external_sync_connection
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.synced_activity ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.synced_activity;
CREATE POLICY tenant_isolation ON rock.synced_activity
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.external_sync_connection TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.synced_activity TO rock_app;
