-- Step 4b: Dynamic access policy overrides, custom objects, formula fields, and page layouts.
CREATE TABLE IF NOT EXISTS rock.access_policy_override (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  policy_revision integer NOT NULL DEFAULT 1 CHECK (policy_revision >= 1),
  access_epoch text NOT NULL DEFAULT 'rock-access-v1',
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE rock.access_policy_override ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.access_policy_override;
CREATE POLICY tenant_isolation ON rock.access_policy_override
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON rock.access_policy_override TO rock_app;

CREATE TABLE IF NOT EXISTS rock.custom_object_def (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  label text NOT NULL,
  plural_label text NOT NULL,
  description text NOT NULL DEFAULT '',
  visibility_scope text NOT NULL DEFAULT 'owner_hierarchy'
    CHECK (visibility_scope IN ('tenant_wide', 'owner_hierarchy')),
  active boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, key)
);

ALTER TABLE rock.custom_object_def ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.custom_object_def;
CREATE POLICY tenant_isolation ON rock.custom_object_def
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.custom_object_def TO rock_app;

CREATE TABLE IF NOT EXISTS rock.custom_object_field (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  object_def_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label text NOT NULL,
  type text NOT NULL CHECK (type IN (
    'text', 'textarea', 'number', 'integer', 'date', 'boolean', 'select',
    'lookup_account', 'lookup_deal', 'formula'
  )),
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  formula_expr text,
  formula_return_type text
    CHECK (formula_return_type IS NULL OR formula_return_type IN ('number', 'text', 'boolean')),
  required boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, object_def_id) REFERENCES rock.custom_object_def (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, object_def_id, key)
);

CREATE INDEX IF NOT EXISTS custom_object_field_tenant_obj_sort
  ON rock.custom_object_field (tenant_id, object_def_id, sort, key);

ALTER TABLE rock.custom_object_field ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.custom_object_field;
CREATE POLICY tenant_isolation ON rock.custom_object_field
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.custom_object_field TO rock_app;

CREATE TABLE IF NOT EXISTS rock.custom_object_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  object_def_id uuid NOT NULL,
  name text NOT NULL,
  owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  values jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  archived_at timestamptz,
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, object_def_id) REFERENCES rock.custom_object_def (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS custom_object_record_tenant_obj_active_upd
  ON rock.custom_object_record (tenant_id, object_def_id, archived_at, updated_at DESC);

ALTER TABLE rock.custom_object_record ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.custom_object_record;
CREATE POLICY tenant_isolation ON rock.custom_object_record
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.custom_object_record TO rock_app;

CREATE TABLE IF NOT EXISTS rock.page_layout (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  object_key text NOT NULL CHECK (object_key ~ '^(deal|account|contact|lead|case|contract|custom:[a-z][a-z0-9_]{1,39})$'),
  name text NOT NULL,
  sections jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_default boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  updated_by uuid REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, object_key, name)
);

CREATE UNIQUE INDEX IF NOT EXISTS page_layout_tenant_object_default_uniq
  ON rock.page_layout (tenant_id, object_key)
  WHERE is_default = true;

ALTER TABLE rock.page_layout ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.page_layout;
CREATE POLICY tenant_isolation ON rock.page_layout
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.page_layout TO rock_app;
