import { randomUUID } from "node:crypto";
import { aiDefaults, aiPolicy, type AiLimits } from "./ai-config";
import { MODEL, type Adapter } from "./gemini";
import { assessInput, inputLimit } from "./input-check";
import { ExtractionError, formats, type SchemaVersion } from "./validation";
import { transaction, appendEvent, type Client } from "./lifecycle";
import { validateSource as validateThreadSource } from "../action-thread/contract";
import { geminiUsage } from "./quota";

export const inputRejections = ["INPUT_TOO_SHORT", "INPUT_UNCLEAR", "INPUT_INSTRUCTIONS_ONLY"];

// Records a truthful, provider-free validation failure so How It Works can
// show exactly what happened. No worker, lease or provider step is created.
async function rejectInput(
  c: Client,
  run: { id: string; user_id: string },
  code: string,
  reason: string,
) {
  const started = (await c.query("SELECT clock_timestamp() AS at")).rows[0].at;
  const step = randomUUID();
  await c.query(
    `INSERT INTO threadline_execution_steps(id,user_id,run_id,step_key,attempt,status,started_at,completed_at,duration_ms,input_summary,output_summary,error_code)
     VALUES($1,$2,$3,'validate_source',1,'failed',$4,clock_timestamp(),
       GREATEST(0,extract(epoch FROM(clock_timestamp()-$4::timestamptz))*1000)::bigint,
       'Saved Brain Dump text','Deterministic input check; no provider request',$5)`,
    [step, run.user_id, run.id, started, code],
  );
  await appendEvent(c, run.id, "step_started", { key: "validate_source" }, step);
  await appendEvent(c, run.id, "step_failed", { key: "validate_source", code, attempt: 1, reason, provider_contacted: false }, step);
  await c.query(
    "UPDATE threadline_runs SET status='failed',started_at=$2,completed_at=clock_timestamp(),error_code=$3 WHERE id=$1",
    [run.id, started, code],
  );
  await appendEvent(c, run.id, "failed", {
    code,
    outcome: "stopped",
    action: "Rejected before contacting Gemini. The saved Brain Dump is unchanged; edit it to describe a goal or task, or plan manually.",
    provider_contacted: false,
    input_preserved: true,
  }, step);
  return (await c.query("SELECT * FROM threadline_runs WHERE id=$1", [run.id])).rows[0];
}

// Creation acknowledges only durable queued state. No provider work in the request.
export async function extract(
  user: string,
  sourceId: string,
  key: string,
  mode: Adapter["mode"] = "gemini",
  version: SchemaVersion = 1,
  regenerate = false,
) {
  return transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(72810382)");
    const policy: AiLimits = mode === "gemini" ? await aiPolicy(user, c) : { ...aiDefaults };
    if (mode === "gemini" && version === 1)
      throw new ExtractionError("PLANNING_SCHEMA_REQUIRED", 400);
    const source = (
      await c.query(
        "SELECT * FROM threadline_source_revisions WHERE id=$1 AND user_id=$2",
        [sourceId, user],
      )
    ).rows[0];
    if (!source) throw new ExtractionError("SOURCE_NOT_FOUND", 404);
    if (version >= 2) {
      const doc = (
        await c.query(
          "SELECT archived_at FROM threadline_documents WHERE id=$1 AND user_id=$2 FOR SHARE",
          [source.document_id, user],
        )
      ).rows[0];
      if (doc.archived_at) throw new ExtractionError("DOCUMENT_ARCHIVED", 409);
    }
    // Over-limit input is refused before a run exists; the draft stays saved.
    if (source.source_text.length > inputLimit)
      throw new ExtractionError("SOURCE_TOO_LARGE");
    if (version === 3) validateThreadSource(source.source_text);
    const prior = (
      await c.query(
        "SELECT * FROM threadline_runs WHERE user_id=$1 AND idempotency_key=$2",
        [user, key],
      )
    ).rows[0];
    if (prior) {
      if (
        prior.source_revision_id !== sourceId ||
        prior.schema_version !== version ||
        prior.provider !== mode ||
        (Boolean(prior.retry_of) !== regenerate && !inputRejections.includes(prior.error_code))
      )
        throw new ExtractionError("IDEMPOTENCY_CONFLICT", 409);
      return prior;
    }
    let retryOf: string | null = null;
    if (mode === "gemini" || version === 3 || regenerate) {
      // Prioritize active runs and meaningful completed plans/threads; allow consented
      // regeneration after terminal failures or successful-but-empty v2 plans.
      const existing = (
        await c.query(
          `SELECT r.*,
             (SELECT count(*)::int FROM threadline_plan_actions p
              JOIN threadline_knowledge_blocks b ON b.id=p.block_id AND b.user_id=p.user_id
              WHERE b.originating_run_id=r.id AND b.user_id=r.user_id) AS action_count
           FROM threadline_runs r
           WHERE r.user_id=$1 AND r.source_revision_id=$2
             AND r.provider=$3 AND r.model=$4 AND r.pipeline_version=$5 AND r.schema_version=$6
           ORDER BY CASE
             WHEN r.status IN ('queued','running') THEN 0
             WHEN r.status = 'succeeded' AND (
               r.schema_version <> 2 OR EXISTS (
                 SELECT 1 FROM threadline_plan_actions p
                 JOIN threadline_knowledge_blocks b ON b.id=p.block_id AND b.user_id=p.user_id
                 WHERE b.originating_run_id=r.id AND b.user_id=r.user_id
               )
             ) THEN 0
             ELSE 1
           END, r.created_at DESC, r.id DESC
           LIMIT 1`,
          [user, sourceId, mode, MODEL, formats[version].pipeline, version],
        )
      ).rows[0];
      if (regenerate) {
        if (!existing) throw new ExtractionError("REGENERATION_NOT_AVAILABLE", 409);
        const emptySucceededPlan =
          version === 2 &&
          existing.status === "succeeded" &&
          Number(existing.action_count) === 0;
        if (
          ["queued", "running"].includes(existing.status) ||
          (existing.status === "succeeded" && !emptySucceededPlan)
        )
          throw new ExtractionError(
            version === 3 ? "THREAD_REQUEST_EXISTS" : "PLAN_REQUEST_EXISTS",
            409,
          );
        if (inputRejections.includes(existing.error_code)) return existing;
        retryOf = existing.id;
      } else if (existing) {
        if (version === 3 && !inputRejections.includes(existing.error_code))
          throw new ExtractionError("THREAD_REQUEST_EXISTS", 409);
        return existing;
      }
    }
    const verdict = assessInput(source.source_text);

    if (mode === "gemini" && verdict.ok) {
      const usage = await geminiUsage(c, user);
      if (usage.blocked) throw new ExtractionError("QUOTA_EXHAUSTED", 429);
      const queued = (
        await c.query(
          `SELECT count(*)::int total,count(*) FILTER(WHERE user_id=$1)::int own
            FROM threadline_runs WHERE provider='gemini' AND model=$2 AND status IN ('queued','running')`,
          [user, MODEL],
        )
      ).rows[0];
      if (usage.daily + queued.total >= policy.projectDaily)
        throw new ExtractionError("PROJECT_DAILY_QUOTA", 429);
      if (usage.user_daily + queued.own >= policy.userDaily)
        throw new ExtractionError("DAILY_QUOTA", 429);
      if (queued.total >= policy.projectQueue || queued.own >= policy.userQueue)
        throw new ExtractionError("QUEUE_FULL", 429);
    }
    const run = (
      await c.query(
        `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,pipeline_version,schema_version,provider,model,prompt_version,retry_of,production_consented_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $12 THEN clock_timestamp() END) RETURNING *`,
        [
          randomUUID(),
          user,
          sourceId,
          source.document_id,
          key,
          formats[version].pipeline,
          version,
          mode,
          MODEL,
          formats[version].prompt,
          retryOf,
          mode === "gemini",
        ],
      )
    ).rows[0];
    await appendEvent(c, run.id, "queued", {
      source_revision_id: sourceId,
      provider: mode,
      ...(retryOf ? { retry_of: retryOf } : {}),
    });
    if (!verdict.ok) return rejectInput(c, run, verdict.code, verdict.reason);
    return run;
  });
}

// What the Brain Dump screen shows before consent: whether AI can be used now
// and how much of today's personal allowance remains.
export type Availability = {
  enabled: boolean;
  reason?: string;
  retry_at?: Date | null;
  limits?: { daily_limit: number; remaining_today: number; resets_at: Date };
};
export async function aiAvailability(user: string, mode: Adapter["mode"] = "gemini"): Promise<Availability> {
  if (mode === "mock") return { enabled: true };
  try {
    return await transaction(async (c) => {
      const policy = await aiPolicy(user, c);
      const usage = await geminiUsage(c, user);
      const queued = (
        await c.query(
          `SELECT count(*)::int total,count(*) FILTER(WHERE user_id=$1)::int own
            FROM threadline_runs WHERE provider='gemini' AND model=$2 AND status IN ('queued','running')`,
          [user, MODEL],
        )
      ).rows[0];
      const used = usage.user_daily + queued.own;
      const limits = {
        daily_limit: policy.userDaily,
        remaining_today: Math.max(0, policy.userDaily - used),
        resets_at: usage.resets_at,
      };
      if (usage.blocked)
        return { enabled: false, reason: "QUOTA_EXHAUSTED", retry_at: usage.blocked_until, limits };
      if (usage.daily + queued.total >= policy.projectDaily)
        return { enabled: false, reason: "PROJECT_DAILY_QUOTA", limits };
      if (used >= policy.userDaily)
        return { enabled: false, reason: "DAILY_QUOTA", limits };
      return { enabled: true, limits };
    });
  } catch (error) {
    if (error instanceof ExtractionError) return { enabled: false, reason: error.code };
    throw error;
  }
}
