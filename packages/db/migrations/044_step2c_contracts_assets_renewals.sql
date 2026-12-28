-- Step 2c: Contracts, contract line snapshots, installed assets, and renewal alert log.

-- Ensure composite unique (tenant_id, id) keys exist on parent tables so new FKs enforce tenant boundaries.
do $$ begin
  alter table rock.account add constraint uq_account_tenant_id unique (tenant_id, id);
exception when duplicate_object then null;
end $$;

do $$ begin
  alter table rock.deal add constraint uq_deal_tenant_id unique (tenant_id, id);
exception when duplicate_object then null;
end $$;

do $$ begin
  alter table rock.quote add constraint uq_quote_tenant_id unique (tenant_id, id);
exception when duplicate_object then null;
end $$;

do $$ begin
  alter table rock.product add constraint uq_product_tenant_id unique (tenant_id, id);
exception when duplicate_object then null;
end $$;

-- Expand rock.notification.kind CHECK constraint to include 'contract_renewal'.
do $$
declare
  cname text;
begin
  for cname in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace ns on ns.oid = rel.relnamespace
     where ns.nspname = 'rock'
       and rel.relname = 'notification'
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) like '%kind%'
  loop
    execute format('alter table rock.notification drop constraint %I', cname);
  end loop;
  alter table rock.notification
    add constraint notification_kind_check
    check (kind in ('approval_requested', 'approval_decided', 'task_assigned', 'task_due', 'handover', 'system', 'contract_renewal'));
end $$;

-- 1. Contracts
create table if not exists rock.contract (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  contract_number text not null check (contract_number <> ''),
  account_id uuid not null,
  deal_id uuid,
  source_quote_id uuid,
  source_quote_revision int,
  source_quote_hash text,
  title text not null check (title <> ''),
  status text not null default 'draft'
    check (status in ('draft', 'active', 'pending_renewal', 'renewed', 'expired', 'cancelled')),
  start_date date not null,
  end_date date not null,
  auto_renew boolean not null default false,
  renewal_notice_days int not null default 30 check (renewal_notice_days between 1 and 365),
  billing_cycle text not null default 'annual'
    check (billing_cycle in ('one_time', 'monthly', 'annual')),
  total_amount bigint not null default 0 check (total_amount between 0 and 1000000000000),
  owner_id uuid not null references rock.app_user (id),
  notes text not null default '',
  version int not null default 1,
  created_by uuid not null references rock.app_user (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  check (end_date >= start_date),
  unique (tenant_id, id),
  unique (tenant_id, contract_number),
  foreign key (tenant_id, account_id) references rock.account (tenant_id, id),
  foreign key (tenant_id, deal_id) references rock.deal (tenant_id, id),
  foreign key (tenant_id, source_quote_id) references rock.quote (tenant_id, id)
);

create index if not exists idx_contract_tenant_owner on rock.contract (tenant_id, owner_id) where archived_at is null;
create index if not exists idx_contract_tenant_account on rock.contract (tenant_id, account_id) where archived_at is null;
create index if not exists idx_contract_tenant_renewal on rock.contract (tenant_id, status, end_date) where archived_at is null;

alter table rock.contract enable row level security;
alter table rock.contract force row level security;
drop policy if exists tenant_isolation on rock.contract;
create policy tenant_isolation on rock.contract for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock.contract to rock_app;

-- 2. Contract line snapshots
create table if not exists rock.contract_line (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  contract_id uuid not null,
  line_no int not null check (line_no >= 1),
  product_id uuid,
  description text not null check (description <> ''),
  quantity int not null check (quantity between 1 and 1000000),
  unit_price bigint not null check (unit_price between 0 and 1000000000000),
  net_amount bigint not null check (net_amount between 0 and 1000000000000),
  tax_rate_bp int not null default 0 check (tax_rate_bp in (0, 800, 1000)),
  billing_cycle text not null default 'one_time'
    check (billing_cycle in ('one_time', 'monthly', 'annual')),
  unique (tenant_id, contract_id, line_no),
  foreign key (tenant_id, contract_id) references rock.contract (tenant_id, id) on delete cascade,
  foreign key (tenant_id, product_id) references rock.product (tenant_id, id)
);

create index if not exists idx_contract_line_tenant_contract on rock.contract_line (tenant_id, contract_id);

alter table rock.contract_line enable row level security;
alter table rock.contract_line force row level security;
drop policy if exists tenant_isolation on rock.contract_line;
create policy tenant_isolation on rock.contract_line for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock.contract_line to rock_app;

-- 3. Installed assets
create table if not exists rock.installed_asset (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  asset_code text not null check (asset_code <> ''),
  account_id uuid not null,
  contract_id uuid,
  product_id uuid,
  source_quote_id uuid,
  source_quote_revision int,
  name text not null check (name <> ''),
  serial_number text not null default '',
  quantity int not null default 1 check (quantity between 1 and 1000000),
  status text not null default 'active'
    check (status in ('planned', 'active', 'maintenance', 'retired')),
  installed_at date,
  warranty_end_date date,
  owner_id uuid not null references rock.app_user (id),
  notes text not null default '',
  version int not null default 1,
  created_by uuid not null references rock.app_user (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  unique (tenant_id, id),
  unique (tenant_id, asset_code),
  foreign key (tenant_id, account_id) references rock.account (tenant_id, id),
  foreign key (tenant_id, contract_id) references rock.contract (tenant_id, id),
  foreign key (tenant_id, product_id) references rock.product (tenant_id, id),
  foreign key (tenant_id, source_quote_id) references rock.quote (tenant_id, id)
);

create index if not exists idx_installed_asset_tenant_account on rock.installed_asset (tenant_id, account_id) where archived_at is null;
create index if not exists idx_installed_asset_tenant_contract on rock.installed_asset (tenant_id, contract_id) where archived_at is null;
create index if not exists idx_installed_asset_tenant_owner on rock.installed_asset (tenant_id, owner_id) where archived_at is null;

alter table rock.installed_asset enable row level security;
alter table rock.installed_asset force row level security;
drop policy if exists tenant_isolation on rock.installed_asset;
create policy tenant_isolation on rock.installed_asset for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock.installed_asset to rock_app;

-- 4. Renewal alert idempotency log
create table if not exists rock.renewal_alert_log (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  contract_id uuid not null,
  alert_window_days int not null check (alert_window_days >= 0),
  target_end_date date not null,
  recipient_user_id uuid not null references rock.app_user (id),
  fired_at timestamptz not null default now(),
  unique (tenant_id, contract_id, target_end_date, alert_window_days, recipient_user_id),
  foreign key (tenant_id, contract_id) references rock.contract (tenant_id, id) on delete cascade
);

create index if not exists idx_renewal_alert_log_tenant_contract on rock.renewal_alert_log (tenant_id, contract_id);

alter table rock.renewal_alert_log enable row level security;
alter table rock.renewal_alert_log force row level security;
drop policy if exists tenant_isolation on rock.renewal_alert_log;
create policy tenant_isolation on rock.renewal_alert_log for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock.renewal_alert_log to rock_app;
