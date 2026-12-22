-- 008: Configurable retention policy (soft-archive / anonymize; no hard deletes) and contact anonymization marker.
ALTER TABLE rock.contact ADD COLUMN anonymized_at timestamptz;
CREATE TABLE rock.retention_policy (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  lead_archive_days integer NOT NULL DEFAULT 365 CHECK (lead_archive_days BETWEEN 30 AND 3650),
  contact_anonymize_days integer NOT NULL DEFAULT 1095 CHECK (contact_anonymize_days BETWEEN 180 AND 3650),
  deal_archive_days integer NOT NULL DEFAULT 730 CHECK (deal_archive_days BETWEEN 90 AND 3650),
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE rock.retention_policy ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.retention_policy FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
