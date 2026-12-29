-- Step 1b-1: Production-ready external sync (OAuth PKCE state, refresh tokens, expiry, account identity,
-- connection epoch, backoff, status, known-contact filter) and synced activity retention policy.
ALTER TABLE rock.external_sync_connection
  ADD COLUMN IF NOT EXISTS provider_account_id text,
  ADD COLUMN IF NOT EXISTS refresh_token_encrypted text,
  ADD COLUMN IF NOT EXISTS token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS connection_epoch integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'connected', 'needs_reauth', 'error')),
  ADD COLUMN IF NOT EXISTS last_error_code text,
  ADD COLUMN IF NOT EXISTS last_error_at timestamptz,
  ADD COLUMN IF NOT EXISTS known_contacts_only boolean NOT NULL DEFAULT true;

UPDATE rock.external_sync_connection
   SET status = 'connected'
 WHERE enabled = true
   AND token_encrypted IS NOT NULL
   AND status = 'disconnected';

CREATE TABLE IF NOT EXISTS rock.external_sync_oauth_state (
  state text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  code_verifier_encrypted text NOT NULL,
  redirect_uri text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS external_sync_oauth_state_expiry
  ON rock.external_sync_oauth_state (expires_at);

ALTER TABLE rock.external_sync_oauth_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.external_sync_oauth_state;
CREATE POLICY tenant_isolation ON rock.external_sync_oauth_state
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

-- Revoke default UPDATE privilege inherited from migration 003 so state rows are strictly insert/read/delete-once.
REVOKE UPDATE ON rock.external_sync_oauth_state FROM rock_app;
GRANT SELECT, INSERT, DELETE ON rock.external_sync_oauth_state TO rock_app;

ALTER TABLE rock.retention_policy
  ADD COLUMN IF NOT EXISTS synced_activity_purge_days integer NOT NULL DEFAULT 180
    CHECK (synced_activity_purge_days BETWEEN 7 AND 3650);
