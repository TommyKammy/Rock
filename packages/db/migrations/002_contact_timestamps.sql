-- 002: Customer-contact timestamp for stall detection.
-- A deal is stalled based on the last actual customer-facing contact (call / meeting / email activity,
-- or completing a linked call / meeting / email task), not on every record edit such as a manager note.
-- Existing rows start from touched_at, the only historical signal available, so pre-migration behaviour is preserved.
ALTER TABLE rock.deal ADD COLUMN last_contact_at timestamptz;
UPDATE rock.deal SET last_contact_at = touched_at WHERE last_contact_at IS NULL;
CREATE INDEX deal_last_contact ON rock.deal (tenant_id, last_contact_at);
COMMENT ON COLUMN rock.deal.last_contact_at IS 'Last customer-facing contact (call/meeting/email). NULL means no contact since creation; stall clock falls back to created_at.';
