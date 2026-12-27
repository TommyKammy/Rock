-- Phase D2: Saved custom reports powered by an allowlisted Cube-compatible semantic layer.
CREATE TABLE IF NOT EXISTS rock.custom_report (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  scope text NOT NULL CHECK (scope IN ('personal', 'team')),
  name text NOT NULL,
  cube_name text NOT NULL CHECK (cube_name IN ('deals', 'quotes', 'tasks', 'activities')),
  query_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(query_json) = 'object'),
  chart_type text NOT NULL DEFAULT 'bar' CHECK (chart_type IN ('bar', 'line', 'pie', 'table', 'kpi')),
  schedule_cron text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS custom_report_lookup_idx
  ON rock.custom_report (tenant_id, scope, owner_id);

ALTER TABLE rock.custom_report ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.custom_report;
CREATE POLICY tenant_isolation ON rock.custom_report
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.custom_report TO rock_app;
