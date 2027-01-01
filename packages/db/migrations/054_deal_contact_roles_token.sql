-- Add per-deal concurrency token for deal_contact_role edits.
alter table rock.deal
  add column if not exists contact_roles_token uuid not null default gen_random_uuid();
