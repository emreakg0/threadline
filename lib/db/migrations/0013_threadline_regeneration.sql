-- Allow explicit consented regeneration after terminal non-succeeded runs
-- or successful-but-empty v2 action plans, while enforcing at most one
-- active run or meaningful completed plan/thread per revision.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DROP INDEX IF EXISTS threadline_gemini_planning_revision;
CREATE UNIQUE INDEX threadline_gemini_planning_revision
  ON threadline_runs (user_id, source_revision_id, model, pipeline_version)
  WHERE provider = 'gemini' AND schema_version = 2 AND status IN ('queued', 'running');

CREATE FUNCTION threadline_guard_meaningful_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider = 'gemini' AND NEW.schema_version = 2
     AND NEW.status IN ('queued', 'running', 'succeeded') THEN
    IF EXISTS (
      SELECT 1
      FROM threadline_runs r
      WHERE r.id <> NEW.id
        AND r.user_id = NEW.user_id
        AND r.source_revision_id = NEW.source_revision_id
        AND r.provider = 'gemini'
        AND r.model = NEW.model
        AND r.pipeline_version = NEW.pipeline_version
        AND r.schema_version = 2
        AND r.status = 'succeeded'
        AND EXISTS (
          SELECT 1
          FROM threadline_knowledge_blocks b
          JOIN threadline_plan_actions p
            ON p.block_id = b.id AND p.user_id = b.user_id
          WHERE b.originating_run_id = r.id AND b.user_id = r.user_id
        )
    ) THEN
      RAISE EXCEPTION 'Completed action plan with actions already exists for revision' USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER threadline_runs_meaningful_plan_guard
  BEFORE INSERT OR UPDATE OF status ON threadline_runs
  FOR EACH ROW EXECUTE FUNCTION threadline_guard_meaningful_plan();

DROP INDEX IF EXISTS threadline_runs_unique_action_thread;
CREATE UNIQUE INDEX threadline_runs_unique_action_thread
  ON threadline_runs (user_id, source_revision_id, provider, model, pipeline_version)
  WHERE schema_version = 3 AND status IN ('queued', 'running', 'succeeded');
