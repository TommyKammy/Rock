-- Phase A3: Quote tax calculation (0% / 8% / 10%), tax rounding mode, grand total, and adopted quote flag.
-- Defaults preserve backward compatibility for existing quotes/lines (tax_rate_bp = 0, tax_rounding = 'floor').
ALTER TABLE rock.quote
  ADD COLUMN IF NOT EXISTS tax_rounding text NOT NULL DEFAULT 'floor'
    CHECK (tax_rounding IN ('floor', 'round', 'ceil')),
  ADD COLUMN IF NOT EXISTS tax_total bigint NOT NULL DEFAULT 0
    CHECK (tax_total BETWEEN 0 AND 1000000000000),
  ADD COLUMN IF NOT EXISTS grand_total bigint NOT NULL DEFAULT 0
    CHECK (grand_total BETWEEN 0 AND 1000000000000),
  ADD COLUMN IF NOT EXISTS is_adopted boolean NOT NULL DEFAULT false;

UPDATE rock.quote SET grand_total = total WHERE grand_total = 0 AND total > 0;

CREATE UNIQUE INDEX IF NOT EXISTS quote_one_adopted_per_deal
  ON rock.quote (tenant_id, deal_id)
  WHERE is_adopted = true AND archived_at IS NULL;

ALTER TABLE rock.quote_line
  ADD COLUMN IF NOT EXISTS tax_rate_bp integer NOT NULL DEFAULT 0
    CHECK (tax_rate_bp IN (0, 800, 1000));
