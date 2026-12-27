-- Phase B3: File attachment metadata (object bytes stored in S3-compatible storage or dev-only local dir).
CREATE TABLE IF NOT EXISTS rock.attachment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  object_type text NOT NULL CHECK (object_type IN ('deal', 'account', 'contact', 'quote')),
  object_id uuid NOT NULL,
  uploader_id uuid NOT NULL REFERENCES rock.app_user (id),
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  storage_key text NOT NULL UNIQUE,
  storage_backend text NOT NULL CHECK (storage_backend IN ('s3', 'local')),
  sha256 text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('pending', 'ready', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS attachment_parent_ready
  ON rock.attachment (tenant_id, object_type, object_id, created_at DESC)
  WHERE status = 'ready';

ALTER TABLE rock.attachment ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.attachment;
CREATE POLICY tenant_isolation ON rock.attachment
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.attachment TO rock_app;
