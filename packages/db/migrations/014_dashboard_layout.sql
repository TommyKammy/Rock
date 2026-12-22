-- 014: Per-user dashboard widget layouts (Insights first; Forecast can reuse the same table).
CREATE TABLE rock.dashboard_layout (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  page text NOT NULL,
  layout jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, page)
);
ALTER TABLE rock.dashboard_layout ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.dashboard_layout FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
