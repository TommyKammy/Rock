-- 013: Soft archive for cancelled quotes only (restore keeps status = 'cancelled').
ALTER TABLE rock.quote ADD COLUMN archived_at timestamptz;
CREATE INDEX quote_tenant_archived ON rock.quote (tenant_id, archived_at) WHERE archived_at IS NOT NULL;
