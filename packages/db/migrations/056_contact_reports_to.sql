-- 056: Add contact reporting-line column (reports_to_contact_id), same-account composite FK,
-- self-reference check, lookup index, and extend anonymized contact invariant check.
DO $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'migration 056 aborted: transaction isolation must be read committed (actual=%)', current_setting('transaction_isolation');
  END IF;

  IF row_security_active('rock.contact'::regclass) THEN
    RAISE EXCEPTION 'migration 056 aborted: row level security is active on rock.contact';
  END IF;

  LOCK TABLE rock.contact IN ACCESS EXCLUSIVE MODE NOWAIT;

  ALTER TABLE rock.contact ADD COLUMN IF NOT EXISTS reports_to_contact_id uuid;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'rock.contact'::regclass
       AND conname = 'contact_tenant_account_id_unique'
  ) THEN
    ALTER TABLE rock.contact
      ADD CONSTRAINT contact_tenant_account_id_unique UNIQUE (tenant_id, account_id, id);
  END IF;

  ALTER TABLE rock.contact DROP CONSTRAINT IF EXISTS contact_reports_to_no_self;
  ALTER TABLE rock.contact
    ADD CONSTRAINT contact_reports_to_no_self
    CHECK (reports_to_contact_id IS NULL OR reports_to_contact_id <> id);

  ALTER TABLE rock.contact DROP CONSTRAINT IF EXISTS contact_reports_to_fk;
  ALTER TABLE rock.contact
    ADD CONSTRAINT contact_reports_to_fk
    FOREIGN KEY (tenant_id, account_id, reports_to_contact_id)
    REFERENCES rock.contact (tenant_id, account_id, id)
    ON UPDATE NO ACTION NOT DEFERRABLE;

  CREATE INDEX IF NOT EXISTS contact_reports_to_idx
    ON rock.contact (tenant_id, account_id, reports_to_contact_id)
    WHERE reports_to_contact_id IS NOT NULL;

  ALTER TABLE rock.contact DROP CONSTRAINT IF EXISTS contact_anonymized_invariants;
  ALTER TABLE rock.contact ADD CONSTRAINT contact_anonymized_invariants CHECK (
    anonymized_at IS NULL
    OR (
      name IS NOT DISTINCT FROM '匿名化済み担当者'
      AND title IS NOT DISTINCT FROM ''
      AND department IS NOT DISTINCT FROM ''
      AND email IS NOT DISTINCT FROM ''
      AND phone IS NOT DISTINCT FROM ''
      AND mobile IS NOT DISTINCT FROM ''
      AND custom IS NOT DISTINCT FROM '{}'::jsonb
      AND is_primary IS NOT DISTINCT FROM false
      AND reports_to_contact_id IS NULL
    )
  );
END $$;
