-- Phase A4 review hardening: add 'sending'/'unknown' states (prevent duplicate resend on post-send DB failure)
-- and next_attempt_at for exponential backoff retries.
ALTER TABLE rock.notification_delivery
  DROP CONSTRAINT IF EXISTS notification_delivery_status_check;

ALTER TABLE rock.notification_delivery
  ADD CONSTRAINT notification_delivery_status_check
  CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'unknown'));

ALTER TABLE rock.notification_delivery
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();

DROP INDEX IF EXISTS rock.notification_delivery_pending;
CREATE INDEX IF NOT EXISTS notification_delivery_pending
  ON rock.notification_delivery (tenant_id, status, next_attempt_at, created_at)
  WHERE status = 'pending';
