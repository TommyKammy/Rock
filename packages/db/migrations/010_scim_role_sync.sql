-- 010: Opt-in SCIM group membership -> Rock role synchronisation.
ALTER TABLE rock.app_user ADD COLUMN scim_role_synced boolean NOT NULL DEFAULT false;
CREATE TABLE rock.scim_settings (
  tenant_id uuid PRIMARY KEY REFERENCES rock.tenant (id),
  role_sync_enabled boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE rock.scim_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rock.scim_settings FOR ALL TO rock_app
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
