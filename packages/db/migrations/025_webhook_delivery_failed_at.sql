-- Issue #10: Record permanent failure timestamp on webhook_delivery so monitoring accurately
-- detects recently failed deliveries even after retry backoffs exceed the monitoring window.

ALTER TABLE rock.webhook_delivery
  ADD COLUMN failed_at timestamptz;

UPDATE rock.webhook_delivery
   SET failed_at = coalesce(next_attempt_at, created_at)
 WHERE status = 'failed'
   AND failed_at IS NULL;

CREATE INDEX webhook_delivery_failed_at_idx
  ON rock.webhook_delivery (tenant_id, failed_at)
  WHERE status = 'failed';
