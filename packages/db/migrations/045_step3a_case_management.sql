-- Step 3a: Standalone case / complaint management (rock.case, rock.case_event) and case_assigned notification kind.

-- Ensure composite unique (tenant_id, id) exists on rock.contact for tenant-scoped FK.
do $$ begin
  alter table rock.contact add constraint uq_contact_tenant_id unique (tenant_id, id);
exception when duplicate_object then null;
end $$;

-- Expand rock.notification.kind CHECK constraint to include 'case_assigned'.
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
    check (kind in ('approval_requested', 'approval_decided', 'task_assigned', 'task_due', 'handover', 'system', 'contract_renewal', 'case_assigned'));
end $$;

-- 1. Cases / customer complaints
create table if not exists rock."case" (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  case_number text not null check (case_number <> ''),
  account_id uuid not null,
  contact_id uuid,
  contract_id uuid,
  asset_id uuid,
  product_id uuid,
  subject text not null check (subject <> ''),
  description text not null default '',
  category text not null default 'inquiry'
    check (category in ('inquiry', 'complaint', 'defect', 'rma', 'billing', 'other')),
  priority text not null default 'normal'
    check (priority in ('low', 'normal', 'high', 'urgent')),
  status text not null default 'new'
    check (status in ('new', 'triaging', 'in_progress', 'waiting_customer', 'resolved', 'closed')),
  due_at date,
  resolved_at timestamptz,
  closed_at timestamptz,
  root_cause text not null default '',
  corrective_action text not null default '',
  action_due_date date,
  rma_number text not null default '',
  owner_id uuid not null references rock.app_user (id),
  version int not null default 1,
  created_by uuid not null references rock.app_user (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  unique (tenant_id, id),
  unique (tenant_id, case_number),
  foreign key (tenant_id, account_id) references rock.account (tenant_id, id),
  foreign key (tenant_id, contact_id) references rock.contact (tenant_id, id),
  foreign key (tenant_id, contract_id) references rock.contract (tenant_id, id),
  foreign key (tenant_id, asset_id) references rock.installed_asset (tenant_id, id),
  foreign key (tenant_id, product_id) references rock.product (tenant_id, id)
);

create index if not exists idx_case_tenant_owner on rock."case" (tenant_id, owner_id) where archived_at is null;
create index if not exists idx_case_tenant_account on rock."case" (tenant_id, account_id) where archived_at is null;
create index if not exists idx_case_tenant_status_due on rock."case" (tenant_id, status, due_at) where archived_at is null;

alter table rock."case" enable row level security;
alter table rock."case" force row level security;
drop policy if exists tenant_isolation on rock."case";
create policy tenant_isolation on rock."case" for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock."case" to rock_app;

-- 2. Case activity timeline events
create table if not exists rock.case_event (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references rock.tenant (id),
  case_id uuid not null,
  actor_id uuid not null references rock.app_user (id),
  kind text not null check (kind in ('created', 'comment', 'customer_reply', 'internal_note', 'status_change', 'owner_change')),
  body text not null default '',
  old_value text,
  new_value text,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, case_id) references rock."case" (tenant_id, id) on delete cascade
);

create index if not exists idx_case_event_tenant_case on rock.case_event (tenant_id, case_id, created_at desc, id desc);

alter table rock.case_event enable row level security;
alter table rock.case_event force row level security;
drop policy if exists tenant_isolation on rock.case_event;
create policy tenant_isolation on rock.case_event for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);
grant select, insert, update, delete on rock.case_event to rock_app;
