-- Step 1a: Allow quote_lines cube in saved custom reports (rock.custom_report.cube_name).
ALTER TABLE rock.custom_report
  DROP CONSTRAINT IF EXISTS custom_report_cube_name_check;

ALTER TABLE rock.custom_report
  ADD CONSTRAINT custom_report_cube_name_check
  CHECK (cube_name IN ('deals', 'quotes', 'quote_lines', 'tasks', 'activities'));
