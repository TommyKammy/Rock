-- Step 4a: Web-to-Lead forms and reusable email templates.
CREATE TABLE IF NOT EXISTS rock.web_to_lead_form (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  token_hash text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  default_owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  default_source text NOT NULL DEFAULT 'web'
    CHECK (default_source IN ('web', 'referral', 'event', 'outbound', 'phone', 'other')),
  allowed_origins text[] NOT NULL DEFAULT '{}'::text[],
  honeypot_field text NOT NULL DEFAULT '_hp',
  enabled boolean NOT NULL DEFAULT false,
  submission_count integer NOT NULL DEFAULT 0,
  last_submitted_at timestamptz,
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS web_to_lead_form_tenant_enabled
  ON rock.web_to_lead_form (tenant_id, enabled);

ALTER TABLE rock.web_to_lead_form ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.web_to_lead_form;
CREATE POLICY tenant_isolation ON rock.web_to_lead_form
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.web_to_lead_form TO rock_app;

CREATE TABLE IF NOT EXISTS rock.email_template (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL,
  category text NOT NULL DEFAULT 'general'
    CHECK (category IN ('general', 'proposal', 'follow_up', 'quote', 'renewal', 'support')),
  subject_template text NOT NULL,
  body_template text NOT NULL,
  shared boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS email_template_shared_name_uniq
  ON rock.email_template (tenant_id, lower(name))
  WHERE shared = true;

CREATE UNIQUE INDEX IF NOT EXISTS email_template_private_name_uniq
  ON rock.email_template (tenant_id, created_by, lower(name))
  WHERE shared = false;

CREATE INDEX IF NOT EXISTS email_template_tenant_category
  ON rock.email_template (tenant_id, category);

ALTER TABLE rock.email_template ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.email_template;
CREATE POLICY tenant_isolation ON rock.email_template
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.email_template TO rock_app;
