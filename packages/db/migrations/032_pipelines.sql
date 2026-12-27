-- Phase C1: Multi-pipeline, configurable stages, and Exit Criteria enforcement.
CREATE TABLE IF NOT EXISTS rock.pipeline (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS pipeline_one_default_per_tenant
  ON rock.pipeline (tenant_id)
  WHERE is_default AND archived_at IS NULL;

CREATE TABLE IF NOT EXISTS rock.pipeline_stage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES rock.tenant (id),
  pipeline_id uuid NOT NULL REFERENCES rock.pipeline (id) ON DELETE CASCADE,
  key text NOT NULL,
  label text NOT NULL,
  category text NOT NULL CHECK (category IN ('open', 'won', 'lost')),
  probability integer NOT NULL CHECK (probability >= 0 AND probability <= 100),
  stall_days integer NOT NULL DEFAULT 14 CHECK (stall_days >= 1 AND stall_days <= 365),
  sort integer NOT NULL DEFAULT 0,
  exit_criteria jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(exit_criteria) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pipeline_id, key)
);

CREATE INDEX IF NOT EXISTS pipeline_stage_lookup
  ON rock.pipeline_stage (tenant_id, pipeline_id, sort);

ALTER TABLE rock.pipeline ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.pipeline;
CREATE POLICY tenant_isolation ON rock.pipeline
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

ALTER TABLE rock.pipeline_stage ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rock.pipeline_stage;
CREATE POLICY tenant_isolation ON rock.pipeline_stage
  USING (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('rock.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON rock.pipeline TO rock_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rock.pipeline_stage TO rock_app;

ALTER TABLE rock.deal
  ADD COLUMN IF NOT EXISTS pipeline_id uuid REFERENCES rock.pipeline (id);

CREATE INDEX IF NOT EXISTS deal_pipeline_idx
  ON rock.deal (tenant_id, pipeline_id)
  WHERE pipeline_id IS NOT NULL;
