-- Synthetic data only: see docs/mvp.md "割り切り".
-- Every table has tenant_id from the start (for now there is one tenant).
CREATE SCHEMA rock;

CREATE TABLE rock.tenant (id uuid PRIMARY KEY, name text NOT NULL);

CREATE TABLE rock.sales_role (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  parent_id uuid REFERENCES rock.sales_role (id), name text NOT NULL
);

CREATE TABLE rock.app_user (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  role_id uuid NOT NULL REFERENCES rock.sales_role (id), name text NOT NULL, sort integer NOT NULL
);

CREATE TABLE rock.account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL CHECK (name <> ''), industry text NOT NULL DEFAULT '',
  owner_id uuid NOT NULL REFERENCES rock.app_user (id), version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rock.deal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  account_id uuid NOT NULL REFERENCES rock.account (id), name text NOT NULL CHECK (name <> ''),
  stage text NOT NULL CHECK (stage IN ('contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost')),
  amount bigint NOT NULL CHECK (amount BETWEEN 0 AND 1000000000000), close_date date NOT NULL,
  next_step text NOT NULL DEFAULT '', owner_id uuid NOT NULL REFERENCES rock.app_user (id),
  stage_since timestamptz NOT NULL DEFAULT now(), -- when the deal entered its current stage
  touched_at timestamptz NOT NULL DEFAULT now(),  -- last update or activity note: "stalled" is counted from here
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_owner ON rock.deal (tenant_id, owner_id);
CREATE INDEX deal_account ON rock.deal (tenant_id, account_id);

-- One history for notes and field changes: the timeline and the manager's "what moved this week" both read it.
CREATE TABLE rock.deal_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  deal_id uuid NOT NULL REFERENCES rock.deal (id), actor_id uuid NOT NULL REFERENCES rock.app_user (id),
  kind text NOT NULL CHECK (kind IN ('created', 'stage', 'amount', 'close_date', 'next_step', 'owner', 'name', 'note', 'call', 'meeting')),
  body text NOT NULL DEFAULT '', old_value text, new_value text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_event_deal ON rock.deal_event (deal_id, created_at DESC);

-- THE visibility rule, in one place: a user sees what they own and what people in roles below theirs own.
-- Every read and write of a deal goes through this function (apps/server/src/access.ts).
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
