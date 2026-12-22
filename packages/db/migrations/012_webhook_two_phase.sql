-- 012: Two-phase webhook delivery: claim rows as 'processing' in a short transaction, send outside the transaction, record each outcome separately.
ALTER TABLE rock.webhook_delivery DROP CONSTRAINT IF EXISTS webhook_delivery_status_check;
ALTER TABLE rock.webhook_delivery ADD CONSTRAINT webhook_delivery_status_check CHECK (status IN ('pending', 'processing', 'delivered', 'failed'));
ALTER TABLE rock.webhook_delivery ADD COLUMN claimed_at timestamptz;
CREATE INDEX webhook_delivery_claim ON rock.webhook_delivery (tenant_id, status, claimed_at);
