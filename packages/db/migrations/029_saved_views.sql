-- Phase B1: Saved views for server-side paginated lists, allowlisted filters, sorting, and column configs.
CREATE TABLE IF NOT EXISTS rock.saved_view (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  object_type text NOT NULL CHECK (object_type IN ('deal', 'lead', 'contact', 'account', 'task')),
  name text NOT NULL,
  scope text NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'team')),
  filter_json jsonb NOT NULL DEFAULT '{"combinator":"and","rules":[]}'::jsonb
    CHECK (jsonb_typeof(filter_json) = 'object'),
  sort_json jsonb NOT NULL DEFAULT '{"field":"close_date","dir":"asc"}'::jsonb
    CHECK (jsonb_typeof(sort_json) = 'object'),
  columns_json jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(columns_json) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS saved_view_lookup
  ON rock.saved_view (tenant_id, object_type, scope, owner_id);

ALTER TABLE rock.saved_view ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.saved_view;
CREATE POLICY tenant_isolation ON rock.saved_view
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.saved_view TO rock_app;
