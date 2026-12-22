-- 005: Monthly quotas/targets and a due date for the structured next step on deals.
ALTER TABLE rock.deal ADD COLUMN next_step_due_date date;

CREATE TABLE rock.quota (
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id),
  month date NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  amount bigint NOT NULL CHECK (amount BETWEEN 0 AND 1000000000000),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, month)
);
CREATE INDEX quota_month ON rock.quota (tenant_id, month, user_id);
ALTER TABLE rock.quota ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.quota FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
