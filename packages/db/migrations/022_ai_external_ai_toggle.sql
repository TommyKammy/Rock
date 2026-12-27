-- 022: Admin-controlled external AI transmission override (WebUI toggle).
-- NULL keeps the legacy ROCK_EXTERNAL_AI_ENABLED environment default; true/false is an explicit admin choice
-- stored environment-wide (not tenant-scoped) so it applies to every tenant and survives restarts.
-- Fail-closed gates remain authoritative: real/undeclared/expired data environments and emergency stop still deny external AI.
ALTER TABLE rock.ai_environment_control ADD COLUMN external_ai_enabled boolean;
COMMENT ON COLUMN rock.ai_environment_control.external_ai_enabled IS 'NULL = use ROCK_EXTERNAL_AI_ENABLED env default; true/false = explicit admin WebUI override (synthetic-only evaluation only, emergency stop still wins).';
