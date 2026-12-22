-- 003: Least-privilege runtime role, tenant RLS, append-only audit.
-- The HTTP app connects as rock_app, which is not the table owner. Every tenant-scoped business table gets
-- a tenant_isolation policy keyed on the transaction-local setting rock.tenant_id (set from the authenticated context).
GRANT USAGE ON SCHEMA rock TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA rock TO rock_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA rock TO rock_app;
REVOKE ALL ON rock.schema_migration FROM rock_app;
REVOKE UPDATE, DELETE, TRUNCATE ON rock.audit_event FROM rock_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA rock GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rock_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA rock GRANT USAGE, SELECT ON SEQUENCES TO rock_app;

-- Audit events are append-only even for the owner: no UPDATE, DELETE or TRUNCATE.
CREATE FUNCTION rock.audit_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rock.audit_event is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_event_no_update_delete BEFORE UPDATE OR DELETE ON rock.audit_event FOR EACH ROW EXECUTE FUNCTION rock.audit_event_append_only();
CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON rock.audit_event FOR EACH STATEMENT EXECUTE FUNCTION rock.audit_event_append_only();

-- RLS for every table carrying tenant_id. The small directory tables tenant/sales_role/app_user are intentionally
-- excluded: they are needed to resolve a login before a tenant context exists and are read-only references to the app.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'rock' AND c.column_name = 'tenant_id' AND c.table_name NOT IN ('sales_role', 'app_user')
     ORDER BY c.table_name
  LOOP
    EXECUTE format('ALTER TABLE rock.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON rock.%I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON rock.%I FOR ALL TO rock_app USING (tenant_id = nullif(current_setting(''rock.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''rock.tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END $$;

COMMENT ON POLICY tenant_isolation ON rock.deal IS 'rock_app sees only rows of the authenticated tenant set via set_config(rock.tenant_id).';
