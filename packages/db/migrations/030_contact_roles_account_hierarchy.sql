-- Phase B2: Deal Contact Roles (Buying Committee) and Account Hierarchy (parent_account_id).
CREATE TABLE IF NOT EXISTS rock.deal_contact_role (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid NOT NULL REFERENCES rock.deal (id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES rock.contact (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('decision_maker', 'champion', 'influencer', 'evaluator', 'procurement', 'other')),
  is_primary boolean NOT NULL DEFAULT false,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, deal_id, contact_id)
);

CREATE INDEX IF NOT EXISTS deal_contact_role_deal
  ON rock.deal_contact_role (tenant_id, deal_id);
CREATE INDEX IF NOT EXISTS deal_contact_role_contact
  ON rock.deal_contact_role (tenant_id, contact_id);

ALTER TABLE rock.deal_contact_role ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.deal_contact_role;
CREATE POLICY tenant_isolation ON rock.deal_contact_role
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.deal_contact_role TO rock_app;

ALTER TABLE rock.account
  ADD COLUMN IF NOT EXISTS parent_account_id uuid REFERENCES rock.account (id);

ALTER TABLE rock.account
  DROP CONSTRAINT IF EXISTS account_parent_not_self;
ALTER TABLE rock.account
  ADD CONSTRAINT account_parent_not_self CHECK (parent_account_id IS NULL OR parent_account_id <> id);

CREATE INDEX IF NOT EXISTS account_parent_idx
  ON rock.account (tenant_id, parent_account_id)
  WHERE parent_account_id IS NOT NULL;
