-- Phase A4: External notification preferences and per-channel delivery ledger (email / Slack).
-- Both tables are strictly tenant-isolated via RLS and granted DML-only to rock_app.
CREATE TABLE IF NOT EXISTS rock.notification_preference (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  email_enabled boolean NOT NULL DEFAULT false,
  slack_enabled boolean NOT NULL DEFAULT false,
  slack_channel text NOT NULL DEFAULT '',
  digest_enabled boolean NOT NULL DEFAULT false,
  kinds jsonb NOT NULL DEFAULT '["approval_requested","approval_decided","task_assigned","task_due","handover","system"]'::jsonb
    CHECK (jsonb_typeof(kinds) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS rock.notification_delivery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  notification_id uuid NOT NULL REFERENCES rock.notification (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  channel text NOT NULL CHECK (channel IN ('email', 'slack')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (notification_id, channel)
);

CREATE INDEX IF NOT EXISTS notification_delivery_pending
  ON rock.notification_delivery (tenant_id, status, created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS notification_delivery_user
  ON rock.notification_delivery (tenant_id, user_id, created_at DESC);

ALTER TABLE rock.notification_preference ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.notification_preference;
CREATE POLICY tenant_isolation ON rock.notification_preference
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.notification_delivery ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.notification_delivery;
CREATE POLICY tenant_isolation ON rock.notification_delivery
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.notification_preference TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.notification_delivery TO rock_app;
