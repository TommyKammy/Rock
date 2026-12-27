-- Issue #4: Minimal existence check for denial auditing on unauthorized 404 responses.
-- Returns ONLY 'same_tenant' | 'other_tenant' | 'none' for an allowlisted table + UUID.
-- Callers receive the exact same HTTP 404 response regardless of the return value;
-- this value is written solely to rock.audit_event so unauthorized lookups leave a trace
-- without recording truly nonexistent/random UUIDs.

CREATE OR REPLACE FUNCTION rock.record_exists_for_denial_audit(
  p_table text,
  p_id uuid,
  p_caller_tenant uuid,
  p_include_archived boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, rock
AS $$
DECLARE
  v_same boolean := false;
  v_other boolean := false;
  v_has_archived boolean := false;
  v_sql_same text;
  v_sql_other text;
BEGIN
  IF p_id IS NULL OR p_caller_tenant IS NULL THEN
    RETURN 'none';
  END IF;

  CASE p_table
    WHEN 'deal', 'account', 'contact', 'lead', 'task', 'quote', 'note_document', 'product' THEN
      v_has_archived := true;
    WHEN 'quote_approval', 'app_user', 'forecast_snapshot', 'webhook_endpoint', 'api_token' THEN
      v_has_archived := false;
    ELSE
      RETURN 'none';
  END CASE;

  IF v_has_archived AND NOT COALESCE(p_include_archived, false) THEN
    v_sql_same := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id = $2 AND archived_at IS NULL)', p_table);
    v_sql_other := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id <> $2 AND archived_at IS NULL)', p_table);
  ELSE
    v_sql_same := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id = $2)', p_table);
    v_sql_other := format('SELECT EXISTS (SELECT 1 FROM rock.%I WHERE id = $1 AND tenant_id <> $2)', p_table);
  END IF;

  EXECUTE v_sql_same INTO v_same USING p_id, p_caller_tenant;
  IF v_same THEN
    RETURN 'same_tenant';
  END IF;

  EXECUTE v_sql_other INTO v_other USING p_id, p_caller_tenant;
  IF v_other THEN
    RETURN 'other_tenant';
  END IF;

  RETURN 'none';
END;
$$;

REVOKE ALL ON FUNCTION rock.record_exists_for_denial_audit(text, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rock.record_exists_for_denial_audit(text, uuid, uuid, boolean) TO rock_app;
