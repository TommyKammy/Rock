-- Per-product minimum unit price (min_unit_price) line-level approval rule, hash v3, and cost_total overflow support.
-- Existing products keep min_unit_price = NULL (unset); unset products require approval when sold below base list price.
-- No new tables are added (rock total tables and RLS coverage are unchanged).

alter table rock.product
  add column if not exists min_unit_price bigint
    check (min_unit_price is null or min_unit_price between 0 and 1000000000000);

alter table rock.quote_line
  add column if not exists min_unit_price bigint
    check (min_unit_price is null or min_unit_price between 0 and 1000000000000);

-- Drop the known 043 single-column CHECK constraints on hash_version/cost_total (plus our named checks for idempotent re-runs)
-- without touching environment-specific composite or custom single-column CHECK constraints.
do $$
declare
  r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'rock.quote'::regclass
      and contype = 'c'
      and (
        conname in ('quote_hash_version_check', 'quote_cost_total_check')
        or (
          array_length(conkey, 1) = 1
          and conkey[1] = (
            select attnum from pg_attribute
            where attrelid = 'rock.quote'::regclass and attname = 'hash_version' and not attisdropped
          )
          and pg_get_constraintdef(oid) ~* 'ARRAY\[1,\s*2\]'
        )
        or (
          array_length(conkey, 1) = 1
          and conkey[1] = (
            select attnum from pg_attribute
            where attrelid = 'rock.quote'::regclass and attname = 'cost_total' and not attisdropped
          )
          and pg_get_constraintdef(oid) ~* 'cost_total\s*>=\s*0'
          and pg_get_constraintdef(oid) ~* '1000000000000'
        )
      )
  loop
    execute format('alter table rock.quote drop constraint %I', r.conname);
  end loop;
end $$;

alter table rock.quote
  alter column cost_total drop not null,
  alter column gross_profit drop not null;

alter table rock.quote
  add column if not exists cost_total_overflow boolean not null default false;

alter table rock.quote
  add constraint quote_hash_version_check
    check (hash_version in (1, 2, 3));

alter table rock.quote
  add constraint quote_cost_total_check
    check (
      (cost_total_overflow and cost_total is null and gross_profit is null and gross_margin_bp is null)
      or (not cost_total_overflow and cost_total is not null and cost_total between 0 and 1000000000000 and gross_profit is not null)
    );

-- Recalculate approval_reasons and requires_approval ONLY for draft quotes.
-- Pending/approved/rejected/confirmed/cancelled quotes and contracts are left untouched.
update rock.quote q
set approval_reasons = calc.reasons,
    requires_approval = (jsonb_array_length(calc.reasons) > 0)
from (
  select
    q2.id,
    (
      case when exists (
        select 1 from rock.quote_line l
        where l.tenant_id = q2.tenant_id and l.quote_id = q2.id and l.product_id is null
      ) then '["free_form_line"]'::jsonb else '[]'::jsonb end
      ||
      case when q2.discount_total::numeric * 10000
        > q2.subtotal::numeric * coalesce(nullif(current_setting('rock.discount_approval_threshold_bp', true), '')::numeric, 1000)
        then '["discount_threshold"]'::jsonb else '[]'::jsonb end
      ||
      case when exists (
        select 1 from rock.quote_line l
        where l.tenant_id = q2.tenant_id and l.quote_id = q2.id and l.product_id is not null
          and (
            (l.min_unit_price is not null and l.net_amount::numeric < l.min_unit_price::numeric * l.quantity::numeric)
            or (l.min_unit_price is null and l.net_amount < l.gross_amount)
          )
      ) then '["below_min_price"]'::jsonb else '[]'::jsonb end
    ) as reasons
  from rock.quote q2
  where q2.status = 'draft'
) calc
where q.id = calc.id
  and q.status = 'draft';
