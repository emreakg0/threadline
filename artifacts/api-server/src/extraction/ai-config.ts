import { pool } from "@workspace/db";
import { transaction, type Client } from "./lifecycle";
import { ExtractionError } from "./validation";

// One AI configuration for development and production. Only the key and the
// switch are required; the published app is reachable by any Google account,
// so generation is limited to an explicit pilot list of verified emails.
//
// Conservative defaults stay below the Gemini Developer API Free Tier limits
// for Flash-Lite models (Google publishes per-project RPM/TPM/RPD values; the
// project's own AI Studio rate-limit page is authoritative).
export const aiDefaults = {
  userDaily: 20,
  projectDaily: 200,
  requestsPerMinute: 10,
  tokensPerMinute: 180_000,
  projectQueue: 10,
  userQueue: 2,
} as const;

const overrides = {
  userDaily: ["THREADLINE_AI_USER_DAILY", 500],
  projectDaily: ["THREADLINE_AI_PROJECT_DAILY", 1000],
  requestsPerMinute: ["THREADLINE_AI_RPM", 15],
} as const;

export type AiLimits = { -readonly [K in keyof typeof aiDefaults]: number };

function limit(name: string, fallback: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new ExtractionError("AI_MISCONFIGURED", 503);
  return value;
}

export function aiLimits(): AiLimits {
  const limits: AiLimits = { ...aiDefaults };
  for (const [field, [name, max]] of Object.entries(overrides) as [keyof typeof overrides, readonly [string, number]][])
    limits[field] = limit(name, aiDefaults[field], max);
  limits.userDaily = Math.min(limits.userDaily, limits.projectDaily);
  return limits;
}

export function allowedEmails() {
  return (process.env.THREADLINE_AI_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

// Synchronous, user-independent configuration. Never logs or returns the key
// outside the provider transport.
export function aiConfiguration() {
  if (process.env.THREADLINE_AI_ENABLED !== "true")
    throw new ExtractionError("AI_DISABLED", 503);
  const key = process.env.GEMINI_API_KEY;
  if (!key || key !== key.trim()) throw new ExtractionError("AI_MISCONFIGURED", 503);
  return { key, ...aiLimits() };
}

// "*" explicitly admits every signed-in Google account with a verified email.
export async function aiPolicy(user: string, client: Client | typeof pool = pool) {
  const config = aiConfiguration();
  const allowed = allowedEmails();
  if (!allowed.includes("*")) {
    const email = (
      await client.query<{ email: string }>(
        "SELECT lower(email) AS email FROM focus_users WHERE id=$1",
        [user],
      )
    ).rows[0]?.email;
    if (!email || !allowed.includes(email))
      throw new ExtractionError("AI_NOT_ALLOWED", 403);
  }
  return config;
}

// The claim already reserved capacity. Stamp this consented lease exactly once
// before transport, including calls that later fail, so a provider request is
// never repeated automatically.
export async function consumeDispatch(runId: string, lease: string, sourceId: string, user: string) {
  await transaction(async (c) => {
    await aiPolicy(user, c);
    const result = await c.query(
      `UPDATE threadline_runs SET production_dispatched_at=clock_timestamp()
       WHERE id=$1 AND lease_token=$2 AND source_revision_id=$3 AND user_id=$4
         AND status='running' AND lease_expires_at>clock_timestamp() AND provider='gemini'
         AND production_consented_at IS NOT NULL AND production_dispatched_at IS NULL
         AND EXISTS (SELECT 1 FROM threadline_execution_steps
           WHERE run_id=$1 AND step_key='extract' AND status='running' AND reserved_tokens>0)`,
      [runId, lease, sourceId, user],
    );
    if (!result.rowCount) throw new ExtractionError("CONSENT_REQUIRED", 403);
  });
}
