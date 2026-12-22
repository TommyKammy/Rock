-- Rock schema v0.2 — synthetic data only: see docs/mvp.md and docs/architecture-delta.md.
-- Every table has tenant_id from the start (for now there is one demo tenant).
CREATE SCHEMA rock;

CREATE TABLE rock.tenant (id uuid PRIMARY KEY, name text NOT NULL);

CREATE TABLE rock.sales_role (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  parent_id uuid REFERENCES rock.sales_role (id), name text NOT NULL,
  is_admin boolean NOT NULL DEFAULT false, sort integer NOT NULL DEFAULT 0
);

CREATE TABLE rock.app_user (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  role_id uuid NOT NULL REFERENCES rock.sales_role (id), name text NOT NULL, sort integer NOT NULL,
  email text, title text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true,
  external_id text, user_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_user_email ON rock.app_user (tenant_id, lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX app_user_user_name ON rock.app_user (tenant_id, lower(user_name)) WHERE user_name IS NOT NULL;
CREATE UNIQUE INDEX app_user_external_id ON rock.app_user (tenant_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE rock.account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL CHECK (name <> ''), industry text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '', custom jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom) = 'object'),
  owner_id uuid NOT NULL REFERENCES rock.app_user (id), version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz
);

CREATE TABLE rock.contact (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  account_id uuid NOT NULL REFERENCES rock.account (id), name text NOT NULL CHECK (name <> ''),
  title text NOT NULL DEFAULT '', department text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', mobile text NOT NULL DEFAULT '',
  is_primary boolean NOT NULL DEFAULT false,
  custom jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom) = 'object'),
  owner_id uuid NOT NULL REFERENCES rock.app_user (id), version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz
);
CREATE INDEX contact_account ON rock.contact (tenant_id, account_id);
CREATE INDEX contact_owner ON rock.contact (tenant_id, owner_id);

CREATE TABLE rock.lead (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  company_name text NOT NULL CHECK (company_name <> ''), contact_name text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'other' CHECK (source IN ('web', 'referral', 'event', 'outbound', 'phone', 'other')),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'working', 'qualified', 'unqualified', 'converted')),
  estimated_amount bigint NOT NULL DEFAULT 0 CHECK (estimated_amount BETWEEN 0 AND 1000000000000),
  notes text NOT NULL DEFAULT '',
  custom jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom) = 'object'),
  owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  converted_at timestamptz, converted_account_id uuid REFERENCES rock.account (id),
  converted_contact_id uuid REFERENCES rock.contact (id), converted_deal_id uuid,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), touched_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz
);
CREATE INDEX lead_owner ON rock.lead (tenant_id, owner_id);
CREATE INDEX lead_status ON rock.lead (tenant_id, status);

CREATE TABLE rock.deal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  account_id uuid NOT NULL REFERENCES rock.account (id), name text NOT NULL CHECK (name <> ''),
  stage text NOT NULL CHECK (stage IN ('contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost')),
  amount bigint NOT NULL CHECK (amount BETWEEN 0 AND 1000000000000), close_date date NOT NULL,
  next_step text NOT NULL DEFAULT '', owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  primary_contact_id uuid REFERENCES rock.contact (id), lost_reason text NOT NULL DEFAULT '',
  management_note text NOT NULL DEFAULT '', -- managers and admins only (AccessKit field permission)
  custom jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom) = 'object'),
  stage_since timestamptz NOT NULL DEFAULT now(), -- when the deal entered its current stage
  touched_at timestamptz NOT NULL DEFAULT now(),  -- last update or activity note: "stalled" is counted from here
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz
);
CREATE INDEX deal_owner ON rock.deal (tenant_id, owner_id);
CREATE INDEX deal_account ON rock.deal (tenant_id, account_id);
ALTER TABLE rock.lead ADD CONSTRAINT lead_converted_deal_fk FOREIGN KEY (converted_deal_id) REFERENCES rock.deal (id);

-- One history for notes and field changes: the timeline and the manager's "what moved this week" both read it.
CREATE TABLE rock.deal_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid NOT NULL REFERENCES rock.deal (id), actor_id uuid NOT NULL REFERENCES rock.app_user (id),
  kind text NOT NULL CHECK (kind IN ('created', 'stage', 'amount', 'close_date', 'next_step', 'owner', 'name', 'note', 'call', 'meeting', 'email', 'task', 'contact', 'lost_reason', 'management_note', 'custom', 'quote', 'document')),
  body text NOT NULL DEFAULT '', old_value text, new_value text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_event_deal ON rock.deal_event (deal_id, created_at DESC);

-- ToDo / call / meeting / email plans. Completing an activity linked to a deal also leaves a deal_event.
CREATE TABLE rock.task (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  title text NOT NULL CHECK (title <> ''), kind text NOT NULL DEFAULT 'todo' CHECK (kind IN ('todo', 'call', 'meeting', 'email')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  due_date date, notes text NOT NULL DEFAULT '',
  assignee_id uuid NOT NULL REFERENCES rock.app_user (id), created_by uuid NOT NULL REFERENCES rock.app_user (id),
  deal_id uuid REFERENCES rock.deal (id), account_id uuid REFERENCES rock.account (id),
  contact_id uuid REFERENCES rock.contact (id), lead_id uuid REFERENCES rock.lead (id),
  completed_at timestamptz, version integer NOT NULL DEFAULT 1, archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_assignee ON rock.task (tenant_id, assignee_id, status, due_date);
CREATE INDEX task_deal ON rock.task (tenant_id, deal_id);

CREATE TABLE rock.product (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  code text NOT NULL CHECK (code <> ''), name text NOT NULL CHECK (name <> ''),
  category text NOT NULL DEFAULT '', unit text NOT NULL DEFAULT '式',
  unit_price bigint NOT NULL CHECK (unit_price BETWEEN 0 AND 1000000000000),
  description text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

-- CPQ-lite: quotes on visible deals carry their own lines and snapshot totals. Discounts at or above the
-- threshold need an approval (Draflow when enabled, otherwise the host approval endpoint) before confirmation.
CREATE TABLE rock.quote (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid NOT NULL REFERENCES rock.deal (id), quote_number text NOT NULL, title text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'confirmed', 'cancelled')),
  valid_until date, notes text NOT NULL DEFAULT '',
  -- subtotal is the list-price basis (sum of list_unit_price * quantity); total is what the customer pays.
  subtotal bigint NOT NULL DEFAULT 0 CHECK (subtotal BETWEEN 0 AND 1000000000000),
  discount_total bigint NOT NULL DEFAULT 0 CHECK (discount_total BETWEEN 0 AND 1000000000000),
  total bigint NOT NULL DEFAULT 0 CHECK (total BETWEEN 0 AND 1000000000000),
  requires_approval boolean NOT NULL DEFAULT false,
  -- content_revision changes only when the priced content changes. version changes on any state change.
  content_revision integer NOT NULL DEFAULT 1, version integer NOT NULL DEFAULT 1,
  confirmed_by uuid REFERENCES rock.app_user (id), confirmed_at timestamptz,
  created_by uuid NOT NULL REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, quote_number)
);
CREATE INDEX quote_deal ON rock.quote (tenant_id, deal_id);

CREATE TABLE rock.quote_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  quote_id uuid NOT NULL REFERENCES rock.quote (id) ON DELETE CASCADE, line_no integer NOT NULL,
  product_id uuid REFERENCES rock.product (id), description text NOT NULL CHECK (description <> ''),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  list_unit_price bigint NOT NULL CHECK (list_unit_price BETWEEN 0 AND 1000000000000), -- catalog price snapshot
  unit_price bigint NOT NULL CHECK (unit_price BETWEEN 0 AND 1000000000000),         -- actual selling price
  discount_bp integer NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  gross_amount bigint NOT NULL CHECK (gross_amount BETWEEN 0 AND 1000000000000), discount_amount bigint NOT NULL CHECK (discount_amount BETWEEN 0 AND 1000000000000),
  net_amount bigint NOT NULL CHECK (net_amount BETWEEN 0 AND 1000000000000), created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quote_id, line_no)
);

-- One approval attempt is bound to the exact quote content (revision + hash + pricing policy).
CREATE TABLE rock.quote_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  quote_id uuid NOT NULL REFERENCES rock.quote (id) ON DELETE CASCADE,
  content_revision integer NOT NULL, content_hash text NOT NULL, policy_version text NOT NULL,
  engine text NOT NULL CHECK (engine IN ('draflow', 'host')), run_id text,
  status text NOT NULL CHECK (status IN ('pending_dispatch', 'pending', 'approved', 'rejected', 'superseded', 'failed')),
  requested_by uuid NOT NULL REFERENCES rock.app_user (id), requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES rock.app_user (id), decided_at timestamptz, decision_note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quote_approval_quote ON rock.quote_approval (tenant_id, quote_id, requested_at DESC);
CREATE UNIQUE INDEX quote_approval_one_open ON rock.quote_approval (quote_id) WHERE status IN ('pending_dispatch', 'pending');

-- Rich notes / minutes. Rock owns the document id and version; Nobita owns the document JSON format.
CREATE TABLE rock.note_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid REFERENCES rock.deal (id), account_id uuid REFERENCES rock.account (id),
  title text NOT NULL CHECK (title <> ''), doc jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES rock.app_user (id), updated_by uuid NOT NULL REFERENCES rock.app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  CHECK (((deal_id IS NOT NULL)::int + (account_id IS NOT NULL)::int) = 1)
);
CREATE INDEX note_document_deal ON rock.note_document (tenant_id, deal_id);
CREATE INDEX note_document_account ON rock.note_document (tenant_id, account_id);

-- Custom fields are limited to defined keys on fixed objects (ADR-0003). No custom objects.
CREATE TABLE rock.custom_field_def (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  object_type text NOT NULL CHECK (object_type IN ('deal', 'account', 'contact', 'lead')),
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'), label text NOT NULL CHECK (label <> ''),
  type text NOT NULL CHECK (type IN ('text', 'textarea', 'number', 'integer', 'date', 'boolean', 'select')),
  options jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(options) = 'array'),
  required boolean NOT NULL DEFAULT false, active boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0, revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, object_type, key)
);

-- Append-only audit trail written in the same transaction as the business change.
CREATE TABLE rock.audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  occurred_at timestamptz NOT NULL DEFAULT now(), actor_id uuid, actor_label text NOT NULL DEFAULT '',
  action text NOT NULL, object_type text NOT NULL DEFAULT '', object_id text NOT NULL DEFAULT '',
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'failure')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_event_tenant ON rock.audit_event (tenant_id, occurred_at DESC, id DESC);

-- Domain events waiting for delivery (worker/outbox). Written with the business change.
CREATE TABLE rock.outbox_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  event_type text NOT NULL, aggregate_type text NOT NULL, aggregate_id text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb, occurred_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz, attempts integer NOT NULL DEFAULT 0, last_error text
);
CREATE INDEX outbox_pending ON rock.outbox_event (id) WHERE processed_at IS NULL;

-- Forecast snapshots are a source of truth for past values. Rows are filtered by current visibility on read.
CREATE TABLE rock.forecast_snapshot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  captured_at timestamptz NOT NULL DEFAULT now(), captured_by uuid REFERENCES rock.app_user (id),
  label text NOT NULL DEFAULT '' -- no totals here: every viewer's totals are computed from the rows they may see
);
CREATE TABLE rock.forecast_snapshot_row (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, snapshot_id uuid NOT NULL REFERENCES rock.forecast_snapshot (id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id), deal_id uuid NOT NULL, account_id uuid NOT NULL,
  owner_id uuid NOT NULL, owner_name text NOT NULL, stage text NOT NULL, amount bigint NOT NULL,
  probability integer NOT NULL, weighted_amount bigint NOT NULL, close_date date NOT NULL, period text NOT NULL
);
CREATE INDEX forecast_snapshot_row_snapshot ON rock.forecast_snapshot_row (snapshot_id, owner_id);

-- Identity links and sessions for OIDC/SAML login. The local user picker never creates these rows.
CREATE TABLE rock.user_identity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id), provider text NOT NULL CHECK (provider IN ('oidc', 'saml')),
  issuer text NOT NULL, subject text NOT NULL, email text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), last_login_at timestamptz,
  UNIQUE (provider, issuer, subject), UNIQUE (user_id, provider, issuer)
);
CREATE TABLE rock.user_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  user_id uuid NOT NULL REFERENCES rock.app_user (id), token_hash text NOT NULL UNIQUE,
  auth_method text NOT NULL CHECK (auth_method IN ('oidc', 'saml')), provider text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE INDEX user_session_user ON rock.user_session (user_id) WHERE revoked_at IS NULL;

-- One-time login transactions (OIDC state/nonce/PKCE verifier, SAML AuthnRequest id) and SAML replay protection.
CREATE TABLE rock.auth_transaction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  provider text NOT NULL CHECK (provider IN ('oidc', 'saml')), state_hash text NOT NULL UNIQUE,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, consumed_at timestamptz
);
CREATE TABLE rock.saml_replay (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  issuer text NOT NULL, assertion_id text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, assertion_id)
);

-- SCIM groups mirror sales roles; SCIM users map to app_user through external_id / userName.
CREATE TABLE rock.scim_group (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  role_id uuid REFERENCES rock.sales_role (id), display_name text NOT NULL,
  external_id text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, role_id)
);
CREATE TABLE rock.scim_group_member (
  group_id uuid NOT NULL REFERENCES rock.scim_group (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES rock.app_user (id), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  PRIMARY KEY (group_id, user_id)
);

-- THE visibility rule, in one place: a user sees what they own and what people in roles below theirs own.
-- Every read and write of owner-scoped objects goes through this function (apps/server/src/access.ts).
CREATE FUNCTION rock.visible_users(p_tenant uuid, p_user uuid) RETURNS TABLE (user_id uuid) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE below (id, depth) AS (
    SELECT u.role_id, 0 FROM rock.app_user u WHERE u.id = p_user AND u.tenant_id = p_tenant
    UNION ALL
    SELECT r.id, b.depth + 1 FROM rock.sales_role r JOIN below b ON r.parent_id = b.id WHERE b.depth < 10
  )
  SELECT p_user WHERE EXISTS (SELECT 1 FROM below)
  UNION
  SELECT u.id FROM rock.app_user u JOIN below b ON u.role_id = b.id WHERE b.depth >= 1 AND u.tenant_id = p_tenant
$$;

-- People who may be assigned new work: visible to the caller and still active.
CREATE FUNCTION rock.assignable_users(p_tenant uuid, p_user uuid) RETURNS TABLE (user_id uuid) LANGUAGE sql STABLE AS $$
  SELECT v.user_id FROM rock.visible_users(p_tenant, p_user) v
  JOIN rock.app_user u ON u.id = v.user_id AND u.tenant_id = p_tenant WHERE u.active
$$;
