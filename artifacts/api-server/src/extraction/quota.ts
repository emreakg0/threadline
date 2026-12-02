import type { Client } from "./lifecycle";

const pacificDay =
  "date_trunc('day', statement_timestamp() AT TIME ZONE 'America/Los_Angeles')";
export const pacificMidnight = `(${pacificDay} AT TIME ZONE 'America/Los_Angeles')`;
export const nextPacificMidnight = `((${pacificDay} + interval '1 day') AT TIME ZONE 'America/Los_Angeles')`;

// Usage counts only admitted provider dispatch attempts (steps with reserved
// tokens). Deterministic input rejections never reach this point.
export async function geminiUsage(c: Client, user: string) {
  const result = await c.query<{
    daily: number;
    user_daily: number;
    rpm: number;
    tpm: number;
    blocked: boolean;
    blocked_until: Date | null;
    resets_at: Date;
  }>(
    `
    WITH cutoff AS (SELECT ${pacificMidnight} AS day, statement_timestamp() AS at)
    SELECT count(*) FILTER (WHERE started_at >= day)::int AS daily,
           count(*) FILTER (WHERE started_at >= day AND user_id=$1)::int AS user_daily,
           count(*) FILTER (WHERE started_at > at - interval '60 seconds')::int AS rpm,
           COALESCE(sum(reserved_tokens) FILTER (WHERE started_at > at - interval '60 seconds'), 0)::int AS tpm,
           EXISTS (SELECT 1 FROM threadline_runs WHERE provider_blocked_until > statement_timestamp()) AS blocked,
           (SELECT max(provider_blocked_until) FROM threadline_runs WHERE provider_blocked_until > statement_timestamp()) AS blocked_until,
           ${nextPacificMidnight} AS resets_at
    FROM cutoff LEFT JOIN threadline_execution_steps
      ON reserved_tokens IS NOT NULL AND started_at >= LEAST(day, at - interval '60 seconds')
    GROUP BY at
  `,
    [user],
  );
  return result.rows[0];
}
