-- 018: Environment-wide runtime emergency stop for external AI and MCP data transmission (ADR-0006).
-- This table is intentionally not tenant-scoped: the switch applies to the whole Rock environment, including all tenants.
CREATE TABLE rock.ai_environment_control (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  runtime_stopped boolean NOT NULL DEFAULT false,
  stopped_at timestamptz,
  stopped_by uuid REFERENCES rock.app_user (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE rock.ai_environment_control IS 'Environment-wide emergency stop switch for external AI/MCP transmission (ADR-0006). Independent of LiteLLM or provider availability.';
GRANT SELECT, INSERT, UPDATE ON rock.ai_environment_control TO rock_app;
REVOKE DELETE, TRUNCATE ON rock.ai_environment_control FROM rock_app;
