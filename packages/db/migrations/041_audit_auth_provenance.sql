-- Issue #37: record authentication method and API token ID as first-class columns on rock.audit_event.
alter table rock.audit_event
  add column if not exists auth_method text,
  add column if not exists token_id uuid;

create index if not exists idx_audit_event_tenant_token
  on rock.audit_event (tenant_id, token_id, occurred_at desc)
  where token_id is not null;

create index if not exists idx_audit_event_tenant_auth_method
  on rock.audit_event (tenant_id, auth_method, occurred_at desc)
  where auth_method is not null;
