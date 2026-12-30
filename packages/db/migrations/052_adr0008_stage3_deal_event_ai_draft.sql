-- ADR-0008 Stage 3: add dedicated 'ai_draft' event kind to rock.deal_event so recording
-- human confirmation of an AI draft does not pollute activity fingerprints or mimic field/task events.
-- No new tables are added (rock table count and RLS coverage remain unchanged).

do $$
declare
  r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'rock.deal_event'::regclass
      and contype = 'c'
      and (
        conname = 'deal_event_kind_check'
        or (
          array_length(conkey, 1) = 1
          and conkey[1] = (
            select attnum from pg_attribute
            where attrelid = 'rock.deal_event'::regclass and attname = 'kind' and not attisdropped
          )
        )
      )
  loop
    execute format('alter table rock.deal_event drop constraint %I', r.conname);
  end loop;
end $$;

alter table rock.deal_event
  add constraint deal_event_kind_check
    check (kind in (
      'created', 'stage', 'amount', 'close_date', 'next_step', 'owner', 'name',
      'note', 'call', 'meeting', 'email', 'task', 'contact', 'lost_reason',
      'management_note', 'custom', 'quote', 'document', 'ai_draft'
    ));
