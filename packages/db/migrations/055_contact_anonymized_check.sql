-- 055: Enforce anonymized contact invariants without deleting or mutating any data.
-- Aborts the entire migration transaction if row-level security is active for the caller
-- or if any un-remediated anonymized contact / deal_contact_role row exists in any tenant.
DO $$
DECLARE
  v_dirty_contacts bigint;
  v_dirty_roles bigint;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'migration 055 aborted: transaction isolation must be read committed (actual=%)', current_setting('transaction_isolation');
  END IF;

  IF row_security_active('rock.contact'::regclass)
     OR row_security_active('rock.deal_contact_role'::regclass) THEN
    RAISE EXCEPTION 'migration 055 aborted: row level security is active on rock.contact or rock.deal_contact_role';
  END IF;

  LOCK TABLE rock.deal_contact_role IN SHARE MODE NOWAIT;
  LOCK TABLE rock.contact IN ACCESS EXCLUSIVE MODE NOWAIT;

  SELECT count(*) INTO v_dirty_contacts
    FROM rock.contact c
   WHERE c.anonymized_at IS NOT NULL
     AND NOT (
       c.name IS NOT DISTINCT FROM '匿名化済み担当者'
       AND c.title IS NOT DISTINCT FROM ''
       AND c.department IS NOT DISTINCT FROM ''
       AND c.email IS NOT DISTINCT FROM ''
       AND c.phone IS NOT DISTINCT FROM ''
       AND c.mobile IS NOT DISTINCT FROM ''
       AND c.custom IS NOT DISTINCT FROM '{}'::jsonb
       AND c.is_primary IS NOT DISTINCT FROM false
     );

  SELECT count(*) INTO v_dirty_roles
    FROM rock.deal_contact_role r
    JOIN rock.contact c ON c.id = r.contact_id
   WHERE c.anonymized_at IS NOT NULL
     AND (
       r.note IS DISTINCT FROM ''
       OR r.is_primary IS DISTINCT FROM false
     );

  IF v_dirty_contacts > 0 OR v_dirty_roles > 0 THEN
    RAISE EXCEPTION 'migration 055 aborted: un-remediated anonymized records remain (contacts=%, roles=%)', v_dirty_contacts, v_dirty_roles;
  END IF;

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
    )
  );
END $$;
