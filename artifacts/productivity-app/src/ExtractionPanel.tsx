import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { WorkspaceIcon } from "./WorkspaceIcon";

export const processingRoute = "#capture/processing/";

const messages: Record<string, string> = {
  AI_DISABLED: "AI planning is turned off right now. You can still build a plan manually.",
  AI_MISCONFIGURED: "AI planning is temporarily unavailable. You can still build a plan manually.",
  AI_NOT_ALLOWED: "AI planning isn't enabled for this account yet. You can still build a plan manually.",
  CONSENT_REQUIRED: "Confirm that you want to send this saved brain dump to Google.",
  THREAD_REQUEST_EXISTS:
    "This saved brain dump already has an Action Thread. Open it to see its status.",
  PLAN_REQUEST_EXISTS:
    "This saved brain dump already has an action plan request. Open it to see its status.",
  REGENERATION_NOT_AVAILABLE:
    "No failed attempt is available to regenerate for this saved brain dump.",
  DAILY_QUOTA:
    "You've used today's AI requests. They reset at midnight Pacific time.",
  PROJECT_DAILY_QUOTA:
    "Threadline has reached today's shared AI limit. It resets at midnight Pacific time.",
  QUOTA_EXHAUSTED:
    "Google's free usage limit was reached, so AI requests are paused for now. Try again later.",
  INPUT_TOO_SHORT:
    "This is too short to plan from. Add what you want to do and any details you know.",
  INPUT_UNCLEAR:
    "This doesn't look like a goal or task yet. Describe what you want to get done. Nothing was sent to Google.",
  INPUT_INSTRUCTIONS_ONLY:
    "This text only gives instructions to the AI. Describe a real goal or task instead. Nothing was sent to Google.",
  QUEUE_FULL: "Several AI requests are already waiting. Try again in a minute.",
  MODEL_UNAVAILABLE: "Google did not make this model available to Threadline.",
  PROVIDER_AUTH: "Google declined access to the model.",
  PROVIDER_REJECTED: "Google rejected the structured planning request.",
  PROVIDER_SAFETY_OR_TRUNCATION:
    "Google returned a blocked or incomplete response.",
  PROVIDER_OUTPUT_LIMIT:
    "Google hit the Action Thread output limit before finishing.",
  PROVIDER_TIMEOUT: "The request timed out. Google may have received it.",
  PROVIDER_NETWORK: "The connection to Google ended before a response arrived.",
  PROVIDER_TRANSIENT: "Google returned a service error.",
  INVALID_JSON: "The response was not valid JSON.",
  INVALID_OUTPUT: "The response did not match the planning format.",
  INVALID_THREAD_SOURCE:
    "Save a brain dump with text under 20,000 characters.",
  INVALID_THREAD: "The response did not match the Action Thread format.",
  INVALID_THREAD_STATUS:
    "The response did not contain the expected steps or clarification.",
  INVALID_THREAD_ENTRY: "The response did not have a valid starting step.",
  DUPLICATE_THREAD_NODE: "The response contained duplicate steps.",
  DANGLING_THREAD_EDGE: "A connection pointed to a missing step.",
  DUPLICATE_OR_SELF_THREAD_EDGE:
    "The response contained an invalid step connection.",
  INVALID_THREAD_BRANCH: "A decision or step had invalid exits.",
  UNBOUNDED_THREAD_CYCLE: "The response contained an unbounded cycle.",
  UNREACHABLE_THREAD_NODE:
    "A step could not be reached from the starting step.",
  INVALID_THREAD_RETRY: "The response contained an invalid retry path.",
  INVALID_PROPOSAL: "The response contained an invalid proposal.",
  QUOTE_NOT_FOUND: "A quote did not match the saved brain dump.",
  AMBIGUOUS_QUOTE: "A quote appears more than once in the saved brain dump.",
  EMPTY_EVIDENCE: "A proposal is missing source evidence.",
  INVALID_EVIDENCE: "The response contained invalid source evidence.",
  UNSUPPORTED_DEADLINE:
    "A proposed deadline was missing from the cited evidence.",
  EVIDENCE_MISMATCH: "A quote did not match the saved brain dump.",
  STORAGE_OR_PROCESSING_FAILURE: "Threadline could not save the result.",
  OUTCOME_UNCERTAIN: "The worker stopped before it could record the outcome.",
  DOCUMENT_ARCHIVED: "This brain dump was archived.",
  SOURCE_TOO_LARGE: "This brain dump is too long for AI planning. Shorten it to under 20,000 characters.",
  MODEL_CONFIG_CHANGED: "This run used an older model or format.",
};
export function planningMessage(code: string) {
  return messages[code];
}

export function ExtractionPanel({
  sourceId,
  documentId,
  disabled,
  visible,
  version = 2,
}: {
  sourceId: string;
  documentId: string;
  disabled: boolean;
  visible: boolean;
  version?: 2 | 3;
}) {
  const thread = version === 3;
  const path = thread ? "/action-threads" : "/extractions";
  const availabilityId = thread
    ? "tl-thread-availability"
    : "tl-plan-availability";
  const [latestRun, setLatestRun] = useState<{
    id: string;
    status: string;
    error_code?: string | null;
    action_count?: number | null;
  }>();
  const [availability, setAvailability] = useState<{
    enabled: boolean;
    reason?: string;
    limits?: { daily_limit: number; remaining_today: number };
  }>();
  const [consented, setConsented] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const key = useRef<string>(undefined);
  const active = useRef(false);
  useEffect(() => {
    if (!visible) return;
    active.current = true;
    let current = true;
    setAvailability(undefined);
    const filter = "?source_revision_id=" + sourceId;
    void api(path + "/availability" + filter)
      .then((result) => {
        if (current) setAvailability(result);
      })
      .catch(() => {
        if (current) {
          setAvailability({ enabled: false });
          setMessage(
            "AI availability could not be checked. You can plan manually.",
          );
        }
      });
    void api("/extractions" + filter)
      .then(({ runs }) => {
        const plan = runs.find(
          (run: { schema_version?: number }) => run.schema_version === version,
        );
        if (current && plan)
          setLatestRun({
            id: plan.id,
            status: plan.status,
            error_code: plan.error_code ?? null,
            action_count: plan.action_count ?? null,
          });
      })
      .catch(() => {});
    return () => {
      current = false;
      active.current = false;
    };
  }, [path, sourceId, version, visible]);

  const emptySucceededPlan =
    !thread &&
    latestRun?.status === "succeeded" &&
    latestRun.action_count === 0;
  const canRegenerate =
    !!latestRun &&
    ((["failed", "interrupted", "cancelled"].includes(latestRun.status) &&
      !latestRun.error_code?.startsWith("INPUT_")) ||
      emptySucceededPlan);
  const runId = canRegenerate ? undefined : latestRun?.id;

  async function develop() {
    if (!consented || disabled || !availability?.enabled || pending) return;
    const originRoute = location.hash;
    setPending(true);
    setMessage("");
    try {
      const run: { id: string; status: string; error_code?: string } = await api(path, "POST", {
        ...(thread ? {} : { schema_version: version }),
        consent: true,
        ...(canRegenerate ? { regenerate: true } : {}),
        source_revision_id: sourceId,
        idempotency_key: (key.current ??= crypto.randomUUID()),
      });
      if (active.current && run.status === "failed" && run.error_code?.startsWith("INPUT_")) {
        // Rejected locally before any provider request; keep the user here to edit.
        key.current = undefined;
        setConsented(false);
        setLatestRun(run);
        setMessage(planningMessage(run.error_code) ?? "Describe a goal or task to plan.");
      } else if (active.current) {
        key.current = undefined;
        setConsented(false);
        setLatestRun(run);
        // A slow acknowledgement should never pull the user out of another view.
        if (location.hash === originRoute)
          location.hash = processingRoute + run.id;
      }
    } catch (error) {
      if (active.current) {
        const code =
          error instanceof ApiError
            ? (error.message.split(": ").at(-1) ?? "")
            : "";
        if (code === "THREAD_REQUEST_EXISTS" || code === "PLAN_REQUEST_EXISTS") {
          key.current = undefined;
          const history = await api(
            "/extractions?source_revision_id=" + sourceId,
          ).catch(() => null);
          const existing = history?.runs.find(
            (run: { schema_version?: number }) =>
              run.schema_version === version,
          );
          if (!active.current) return;
          if (existing) {
            setLatestRun({
              id: existing.id,
              status: existing.status,
              error_code: existing.error_code ?? null,
              action_count: existing.action_count ?? null,
            });
            return;
          }
        }
        if (
          [
            "AI_DISABLED",
            "AI_MISCONFIGURED",
            "AI_NOT_ALLOWED",
            "DAILY_QUOTA",
            "PROJECT_DAILY_QUOTA",
            "QUOTA_EXHAUSTED",
          ].includes(code)
        ) {
          setAvailability({ enabled: false, reason: code });
          return;
        }
        setMessage(
          planningMessage(code) ??
            "The request could not be confirmed. Trying again uses the same request key.",
        );
      }
    } finally {
      setPending(false);
    }
  }
  if (
    thread &&
    !latestRun &&
    !message &&
    (!availability ||
      ["AI_DISABLED", "AI_NOT_ALLOWED"].includes(availability.reason ?? ""))
  )
    return null;
  return (
    <section
      className="tl-next-action"
      aria-label={thread ? "Action Thread generation" : "Action planning"}
    >
      <h2>{thread ? "Action Thread" : "Turn your thoughts into actions"}</h2>
      {(!thread || !runId) && (
        <p id={availabilityId} className="tl-live-state">
          {availability?.enabled
            ? "AI sends this saved brain dump to Google Gemini. Google may use free-tier inputs and outputs to improve its products. Avoid sensitive notes." +
              (availability.limits
                ? ` ${availability.limits.remaining_today} of ${availability.limits.daily_limit} AI requests left today.`
                : "")
            : availability
              ? (planningMessage(availability.reason ?? "") ??
                "AI planning is unavailable.")
              : "Checking AI availability…"}
          {availability?.enabled && (
            <>
              {" "}
              <a
                href="https://ai.google.dev/gemini-api/terms"
                target="_blank"
                rel="noreferrer"
              >
                Gemini API terms
              </a>
            </>
          )}
        </p>
      )}
      {canRegenerate && (
        <>
          <p className="tl-live-state" role="status">
            {emptySucceededPlan
              ? "No actions were proposed in the previous run. Review that run, add actions manually, or regenerate."
              : (planningMessage(latestRun.error_code ?? "") ??
                "The last generation attempt did not finish.")}
          </p>
          <a className="tl-run-link" href={processingRoute + latestRun.id}>
            <WorkspaceIcon name="trace" />{" "}
            <span>
              {emptySucceededPlan
                ? "Open last empty run"
                : "Open last failed attempt"}
            </span>
          </a>
        </>
      )}
      {availability?.enabled && !runId && (
        <label className="tl-plan-consent">
          <input
            aria-describedby={availabilityId}
            type="checkbox"
            checked={consented}
            onChange={(e) => setConsented(e.target.checked)}
          />
          {thread
            ? canRegenerate
              ? "I agree to send this saved brain dump to Google again to regenerate an Action Thread."
              : "I agree to send this saved brain dump to Google to generate an Action Thread."
            : canRegenerate
              ? "I agree to send this saved brain dump to Google again to regenerate an action plan."
              : "I agree to send this saved brain dump to Google for action planning."}
          <small>Keep sensitive, confidential, and personal information out of AI submissions. <a href="/privacy" target="_blank" rel="noopener noreferrer">How Gemini handles data</a></small>
        </label>
      )}
      {runId ? (
        <a className="tl-review-link" href={processingRoute + runId}>
          <WorkspaceIcon name="trace" />{" "}
          <span>
            {thread
              ? "Open Action Thread processing status"
              : "Open processing status"}
          </span>{" "}
          <WorkspaceIcon name="arrow" />
        </a>
      ) : (
        (!thread || availability?.enabled) && (
          <button
            className="tl-primary"
            disabled={
              disabled || pending || !consented || !availability?.enabled
            }
            aria-describedby={availabilityId}
            onClick={() => void develop()}
          >
            {pending
              ? "Saving request…"
              : thread
                ? canRegenerate
                  ? "Regenerate Action Thread"
                  : "Generate Action Thread"
                : canRegenerate
                  ? "Regenerate action plan"
                  : "Develop action plan"}
          </button>
        )
      )}
      {message && <p role="alert">{message}</p>}
      {!thread && (
        <>
          <a className="tl-review-link" href={"#capture/plan/" + documentId}>
            <WorkspaceIcon name="review" /> <span>Open action plan</span>{" "}
            <WorkspaceIcon name="arrow" />
          </a>
          <a className="tl-run-link" href={"#capture/review/" + documentId}>
            <WorkspaceIcon name="review" /> Review knowledge blocks
          </a>
        </>
      )}
    </section>
  );
}
