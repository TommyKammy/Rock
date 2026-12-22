-- 004: In-app notifications and retry scheduling for the transactional outbox.
ALTER TABLE rock.outbox_event ADD COLUMN next_attempt_at timestamptz;
CREATE INDEX outbox_retry ON rock.outbox_event (tenant_id, next_attempt_at, id) WHERE processed_at IS NULL;

CREATE TABLE rock.notification (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  kind text NOT NULL CHECK (kind IN ('approval_requested', 'approval_decided', 'task_assigned', 'task_due', 'handover', 'system')),
  title text NOT NULL CHECK (title <> ''),
  body text NOT NULL DEFAULT '',
  link_type text NOT NULL DEFAULT '',
  link_id uuid,
  dedupe_key text,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_user ON rock.notification (tenant_id, user_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX notification_dedupe ON rock.notification (tenant_id, user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

ALTER TABLE rock.notification ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.notification FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
