-- Step 2a: Customer master enrichment, product default tax rate, stage checklists, and deal checklist progress.

-- 1. Customer master fields on rock.account
alter table rock.account
  add column if not exists account_code text not null default '',
  add column if not exists corporate_number text not null default '',
  add column if not exists customer_type text not null default 'prospect'
    check (customer_type in ('prospect', 'customer', 'partner', 'vendor', 'other')),
  add column if not exists account_status text not null default 'active'
    check (account_status in ('active', 'inactive', 'suspended')),
  add column if not exists billing_address text not null default '',
  add column if not exists payment_terms text not null default '';

create unique index if not exists idx_account_tenant_code_unique
  on rock.account (tenant_id, lower(account_code))
  where account_code <> '' and archived_at is null;

create unique index if not exists idx_account_tenant_corporate_number_unique
  on rock.account (tenant_id, corporate_number)
  where corporate_number <> '' and archived_at is null;

-- 2. Default tax rate on rock.product (default 0 preserves existing fixtures/tests; new UI creations default to 10%)
alter table rock.product
  add column if not exists default_tax_rate_bp int not null default 0
    check (default_tax_rate_bp in (0, 800, 1000));

-- 3. Stage checklist definitions on rock.pipeline_stage
alter table rock.pipeline_stage
  add column if not exists checklist_items jsonb not null default '[]'::jsonb;

-- 4. Per-deal checklist completion records
create table if not exists rock.deal_checklist_item (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  deal_id uuid not null references rock.deal (id) on delete cascade,
  stage_key text not null,
  item_id text not null,
  checked boolean not null default false,
  checked_by uuid references rock.app_user (id),
  checked_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (tenant_id, deal_id, stage_key, item_id)
);

create index if not exists idx_deal_checklist_item_tenant_deal
  on rock.deal_checklist_item (tenant_id, deal_id, stage_key);

alter table rock.deal_checklist_item enable row level security;
alter table rock.deal_checklist_item force row level security;

drop policy if exists tenant_isolation on rock.deal_checklist_item;
create policy tenant_isolation on rock.deal_checklist_item for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

grant select, insert, update, delete on rock.deal_checklist_item to rock_app;
