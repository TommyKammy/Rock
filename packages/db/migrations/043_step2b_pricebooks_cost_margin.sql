-- Step 2b: Price books, product cost & billing cycle, gross-margin approval, hash v2, and won-deal lock.

-- 1. Product cost price & billing cycle
alter table rock.product
  add column if not exists cost_price bigint not null default 0
    check (cost_price between 0 and 1000000000000),
  add column if not exists billing_cycle text not null default 'one_time'
    check (billing_cycle in ('one_time', 'monthly', 'annual'));

-- 2. Price books
create table if not exists rock.price_book (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  code text not null,
  name text not null,
  description text not null default '',
  is_default boolean not null default false,
  active boolean not null default true,
  version int not null default 1,
  created_by uuid references rock.app_user (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, code)
);

create unique index if not exists idx_price_book_tenant_default
  on rock.price_book (tenant_id)
  where is_default = true and active = true;

alter table rock.price_book enable row level security;
alter table rock.price_book force row level security;

drop policy if exists tenant_isolation on rock.price_book;
create policy tenant_isolation on rock.price_book for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

grant select, insert, update, delete on rock.price_book to rock_app;

-- 3. Price book entries
create table if not exists rock.price_book_entry (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references rock.tenant (id),
  price_book_id uuid not null,
  product_id uuid not null references rock.product (id),
  unit_price bigint not null check (unit_price between 0 and 1000000000000),
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, price_book_id) references rock.price_book (tenant_id, id) on delete cascade,
  unique (tenant_id, price_book_id, product_id)
);

create index if not exists idx_price_book_entry_tenant_book
  on rock.price_book_entry (tenant_id, price_book_id);

alter table rock.price_book_entry enable row level security;
alter table rock.price_book_entry force row level security;

drop policy if exists tenant_isolation on rock.price_book_entry;
create policy tenant_isolation on rock.price_book_entry for all to rock_app
  using (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

grant select, insert, update, delete on rock.price_book_entry to rock_app;

-- 4. Quote pricing/cost/margin/hash versioning
alter table rock.quote
  add column if not exists price_book_id uuid,
  add column if not exists cost_total bigint not null default 0
    check (cost_total between 0 and 1000000000000),
  add column if not exists gross_profit bigint not null default 0,
  add column if not exists gross_margin_bp bigint,
  add column if not exists hash_version int not null default 1
    check (hash_version in (1, 2)),
  add column if not exists approval_reasons jsonb not null default '[]'::jsonb;

alter table rock.quote
  alter column gross_margin_bp type bigint;

do $$ begin
  alter table rock.quote
    add constraint fk_quote_tenant_price_book
    foreign key (tenant_id, price_book_id) references rock.price_book (tenant_id, id);
exception when duplicate_object then null;
end $$;

-- 5. Quote line base list price, price book price, cost snapshot, and billing cycle
alter table rock.quote_line
  add column if not exists base_list_unit_price bigint,
  add column if not exists price_book_unit_price bigint,
  add column if not exists cost_unit_price bigint not null default 0
    check (cost_unit_price between 0 and 1000000000000),
  add column if not exists billing_cycle text not null default 'one_time'
    check (billing_cycle in ('one_time', 'monthly', 'annual'));

update rock.quote_line
  set base_list_unit_price = list_unit_price
  where base_list_unit_price is null;

update rock.quote q
  set cost_total = coalesce((select sum(l.cost_unit_price * l.quantity)::bigint from rock.quote_line l where l.quote_id = q.id and l.tenant_id = q.tenant_id), 0),
      gross_profit = q.total - coalesce((select sum(l.cost_unit_price * l.quantity)::bigint from rock.quote_line l where l.quote_id = q.id and l.tenant_id = q.tenant_id), 0),
      gross_margin_bp = case
        when q.total > 0 then greatest(-9007199254740991::bigint, least(9007199254740991::bigint, trunc(((q.total::numeric - coalesce((select sum(l.cost_unit_price * l.quantity)::numeric from rock.quote_line l where l.quote_id = q.id and l.tenant_id = q.tenant_id), 0)) * 10000) / q.total::numeric)::bigint))
        else null
      end
  where q.hash_version = 1;
