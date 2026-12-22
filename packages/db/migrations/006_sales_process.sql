-- 006: Tenant-wide sales process settings (stage probabilities and stall threshold).
CREATE TABLE rock.sales_process (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  probabilities jsonb NOT NULL DEFAULT '{"contact":10,"discovery":25,"proposal":50,"negotiation":75}'::jsonb,
  stall_days integer NOT NULL DEFAULT 14 CHECK (stall_days BETWEEN 1 AND 365),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE rock.sales_process ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.sales_process FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
