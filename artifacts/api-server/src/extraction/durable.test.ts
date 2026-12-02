import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync, fork, type ChildProcess } from "node:child_process";
const schema = "durable_test_" + randomUUID().replaceAll("-", "");
process.env.PGOPTIONS = `-c search_path=${schema}`;
const { pool } = await import("@workspace/db");
const { extract: enqueue } = await import("./service");
const { claim, processOne, finish, heartbeat, fail } = await import("./worker");
const { transaction, appendEvent, recoverExpired, cancel } =
  await import("./lifecycle");
const { ExtractionError } = await import("./validation");
const json = JSON.stringify({
  schema_version: 1,
  blocks: [
    {
      kind: "note",
      content: "🧵 Note",
      uncertainty_reason: null,
      evidence: [{ quote: "🧵 Note", start: 0, end: 6 }],
    },
  ],
});
const mock = { mode: "mock" as const, generate: async () => json };
const children: ChildProcess[] = [];
async function fixture() {
  // Advance only our disposable fixtures out of app daily limits between scenarios.
  await pool.query(
    "UPDATE threadline_runs SET created_at=now()-interval '2 days'",
  );
  const user = "durable-" + randomUUID(),
    doc = randomUUID(),
    source = randomUUID();
  await pool.query("INSERT INTO focus_users VALUES($1,$1,$1)", [user]);
  await pool.query(
    "INSERT INTO threadline_documents(id,user_id,title) VALUES($1,$2,$3)",
    [doc, user, "Fixture"],
  );
  await pool.query(
    "INSERT INTO threadline_source_revisions(id,user_id,document_id,revision,source_text) VALUES($1,$2,$3,1,$4)",
    [source, user, doc, "🧵 Note"],
  );
  return { user, doc, source };
}
async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error("Fixture wait timed out");
}
async function expire(id: string) {
  await pool.query(
    "UPDATE threadline_runs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
}
async function state(id: string) {
  return (await pool.query("SELECT * FROM threadline_runs WHERE id=$1", [id]))
    .rows[0];
}
function child(id: string, wait: boolean) {
  const c = fork(new URL("./worker.fixture.ts", import.meta.url), [], {
    execArgv: ["--import", import.meta.resolve("tsx")],
    env: {
      ...process.env,
      EXTRACTION_TEST_RUN: id,
      EXTRACTION_TEST_WAIT: wait ? "1" : "0",
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  children.push(c);
  return c;
}
async function kill(c: ChildProcess) {
  const ended = new Promise((resolve) => c.once("exit", resolve));
  c.kill("SIGKILL");
  await ended;
}
try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  const m = spawnSync(
    process.execPath,
    [
      new URL("../../../../lib/db/scripts/migrate.mjs", import.meta.url)
        .pathname,
    ],
    { env: process.env, encoding: "utf8", timeout: 60000 },
  );
  assert.equal(m.status, 0);
  let f = await fixture();
  const key = randomUUID();
  const duplicate = await Promise.all(
    Array.from({ length: 8 }, () => enqueue(f.user, f.source, key, "mock")),
  );
  assert.equal(new Set(duplicate.map((r) => r.id)).size, 1);
  const id = duplicate[0].id;
  const another = await enqueue(f.user, f.source, randomUUID(), "mock");
  assert.notEqual(id, another.id);
  const claims = await Promise.all([claim("mock", id), claim("mock", id)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const stale = claims.find(Boolean)!;
  await Promise.all(
    Array.from({ length: 20 }, (_, n) =>
      transaction((c) => appendEvent(c, id, "recovered", { test: n })),
    ),
  );
  const seq = (
    await pool.query(
      "SELECT sequence FROM threadline_execution_events WHERE run_id=$1 ORDER BY sequence",
      [id],
    )
  ).rows.map((r) => Number(r.sequence));
  assert.deepEqual(
    seq,
    seq.map((_, i) => i + 1),
  );
  await cancel(f.user, id);
  assert.equal(await claim("mock", another.id), null);
  assert.equal(await heartbeat(stale), false);
  assert.equal(await finish(stale, []), false);
  await expire(id);
  await cancel(f.user, another.id);
  assert.equal((await state(another.id)).started_at, null);
  assert.ok((await state(another.id)).completed_at);
  f = await fixture();
  let run = await enqueue(f.user, f.source, randomUUID(), "mock");
  let c = child(run.id, true);
  await new Promise((resolve) => c.once("message", resolve));
  await kill(c);
  await expire(run.id);
  assert.equal(await recoverExpired(), 1);
  assert.equal((await state(run.id)).status, "interrupted");
  assert.equal(await recoverExpired(), 0);
  assert.equal(await processOne(mock, run.id), false);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM threadline_knowledge_blocks WHERE originating_run_id=$1",
        [run.id],
      )
    ).rows[0].n,
    0,
  );
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  // Block the INSERT inside its transaction, then kill the actual worker process.
  const blocker = await pool.connect();
  await blocker.query("SELECT pg_advisory_lock(72810499)");
  await pool.query(
    `CREATE FUNCTION block_persist() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(72810499); RETURN NEW; END $$; CREATE TRIGGER block_persist BEFORE INSERT ON threadline_knowledge_blocks FOR EACH ROW EXECUTE FUNCTION block_persist()`,
  );
  c = child(run.id, false);
  await until(async () =>
    Boolean(
      (
        await pool.query(
          "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=72810499 AND NOT granted",
        )
      ).rowCount,
    ),
  );
  await kill(c);
  await blocker.query("SELECT pg_advisory_unlock(72810499)");
  blocker.release();
  await pool.query(
    "DROP TRIGGER block_persist ON threadline_knowledge_blocks; DROP FUNCTION block_persist()",
  );
  await expire(run.id);
  await recoverExpired();
  assert.equal((await state(run.id)).status, "interrupted");
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM threadline_knowledge_blocks WHERE originating_run_id=$1",
        [run.id],
      )
    ).rows[0].n,
    0,
  );
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  let calls = 0;
  const retry = {
    mode: "mock" as const,
    generate: async () => {
      if (++calls === 1) throw new ExtractionError("PROVIDER_TRANSIENT");
      return json;
    },
  };
  await processOne(retry, run.id);
  assert.equal((await state(run.id)).status, "queued");
  assert.equal(await processOne(retry, run.id), false);
  await expire(run.id);
  await processOne(retry, run.id);
  assert.equal(calls, 2);
  assert.equal((await state(run.id)).status, "succeeded");
  assert.equal(await processOne(retry, run.id), false);
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  await processOne(
    {
      mode: "mock",
      generate: async () => {
        throw new ExtractionError("PROVIDER_TRANSIENT");
      },
    },
    run.id,
  );
  await expire(run.id);
  await processOne(
    {
      mode: "mock",
      generate: async () => {
        throw new ExtractionError("PROVIDER_TRANSIENT");
      },
    },
    run.id,
  );
  assert.equal((await state(run.id)).status, "failed");
  assert.equal(await processOne(mock, run.id), false);
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  let release: (v: string) => void = () => {};
  const waiting = processOne(
    {
      mode: "mock",
      generate: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    },
    run.id,
  );
  await until(async () =>
    Boolean(
      (
        await pool.query(
          "SELECT 1 FROM threadline_runs WHERE id=$1 AND status='running'",
          [run.id],
        )
      ).rowCount,
    ),
  );
  await new Promise((r) => setTimeout(r, 100));
  await expire(run.id);
  await recoverExpired();
  release(json);
  await waiting;
  assert.equal((await state(run.id)).status, "interrupted");
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM threadline_knowledge_blocks WHERE originating_run_id=$1",
        [run.id],
      )
    ).rows[0].n,
    0,
  );
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  await cancel(f.user, run.id);
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  await pool.query(
    `CREATE FUNCTION reject_second() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.position=1 THEN RAISE EXCEPTION 'fixture second insert failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_second BEFORE INSERT ON threadline_knowledge_blocks FOR EACH ROW EXECUTE FUNCTION reject_second()`,
  );
  const two = JSON.parse(json);
  two.blocks.push(two.blocks[0]);
  await processOne(
    { mode: "mock", generate: async () => JSON.stringify(two) },
    run.id,
  );
  assert.equal(
    (await state(run.id)).error_code,
    "STORAGE_OR_PROCESSING_FAILURE",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int n FROM threadline_knowledge_blocks WHERE originating_run_id=$1",
        [run.id],
      )
    ).rows[0].n,
    0,
  );
  await pool.query(
    "DROP TRIGGER reject_second ON threadline_knowledge_blocks; DROP FUNCTION reject_second()",
  );
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  const timeoutStart = Date.now();
  await processOne(
    { mode: "mock", generate: () => new Promise(() => {}) },
    run.id,
  );
  assert.equal((await state(run.id)).error_code, "PROVIDER_TIMEOUT");
  assert.ok(Date.now() - timeoutStart >= 11000);
  f = await fixture();
  run = await enqueue(f.user, f.source, randomUUID(), "mock");
  const pendingQuota = await enqueue(f.user, f.source, randomUUID(), "mock");
  await processOne(
    {
      mode: "mock",
      generate: async () => {
        throw new ExtractionError("QUOTA_EXHAUSTED");
      },
    },
    run.id,
  );
  assert.equal((await state(run.id)).error_code, "QUOTA_EXHAUSTED");
  await processOne(mock, pendingQuota.id);
  assert.equal((await state(pendingQuota.id)).error_code, "QUOTA_EXHAUSTED");
  const { ProviderQuotaError, MODEL, tokenReservation } =
    await import("./gemini");
  const { geminiUsage, nextPacificMidnight, pacificMidnight } = await import("./quota");
  const { aiDefaults, consumeDispatch } = await import("./ai-config");
  const { projectDaily, userDaily, userQueue } = aiDefaults;
  assert.deepEqual(aiDefaults, {
    userDaily: 20, projectDaily: 200, requestsPerMinute: 10,
    tokensPerMinute: 180_000, projectQueue: 10, userQueue: 2,
  });
  // Enabled configuration with a synthetic key; transport is never reached here.
  process.env.THREADLINE_AI_ENABLED = "true";
  process.env.GEMINI_API_KEY = "synthetic-durable-fixture";
  const first = await fixture();
  const second = await fixture();
  process.env.THREADLINE_AI_ALLOWED_EMAILS = first.user;
  await assert.rejects(enqueue(second.user, second.source, randomUUID(), "gemini", 2), { code: "AI_NOT_ALLOWED" });
  process.env.THREADLINE_AI_ALLOWED_EMAILS = "*";
  const enqueueLive = (f: typeof first) =>
    enqueue(f.user, f.source, randomUUID(), "gemini", 2);
  const [job, sameRevision] = await Promise.all([
    enqueueLive(first),
    enqueueLive(first),
  ]);
  assert.equal(job.id, sameRevision.id);
  assert.ok(job.production_consented_at, "every Gemini run records consent");
  const queued = await enqueueLive(second);
  assert.equal(job.model, MODEL);
  const results = await Promise.all([
    claim("gemini", job.id),
    claim("gemini", queued.id),
  ]);
  const claimed = results.find((item) => item !== null);
  assert.ok(claimed);
  assert.equal(results.filter(Boolean).length, 1);
  // The dispatch stamp is single-use and bound to the live lease and owner.
  const dispatch = () =>
    consumeDispatch(claimed.id, claimed.lease_token, claimed.source_revision_id, claimed.user_id);
  await assert.rejects(
    consumeDispatch(claimed.id, randomUUID(), claimed.source_revision_id, claimed.user_id),
    { code: "CONSENT_REQUIRED" },
  );
  const permits = await Promise.allSettled([dispatch(), dispatch()]);
  assert.equal(permits.filter((r) => r.status === "fulfilled").length, 1);
  process.env.THREADLINE_AI_ENABLED = "false";
  await assert.rejects(dispatch(), { code: "AI_DISABLED" });
  process.env.THREADLINE_AI_ENABLED = "true";
  const waitingRun = claimed.id === job.id ? queued : job;
  const original = claimed.id === job.id ? first : second;
  assert.equal(await claim("gemini", waitingRun.id), null); // One active run at a time.
  await fail(claimed, new ExtractionError("PROVIDER_TRANSIENT"));
  assert.equal((await state(claimed.id)).status, "failed");
  assert.equal((await enqueueLive(original)).id, claimed.id);
  const usage = () =>
    transaction((client) => geminiUsage(client, claimed.user_id));
  const reserved = await usage();
  assert.equal(reserved.rpm, 1);
  assert.equal(reserved.tpm, tokenReservation(claimed.source));
  await pool.query(
    "UPDATE threadline_execution_steps SET started_at=now()-interval '7 seconds',reserved_tokens=180000 WHERE id=$1",
    [claimed.step],
  );
  assert.equal(await claim("gemini", waitingRun.id), null); // Rolling token budget.
  await pool.query(
    "UPDATE threadline_execution_steps SET started_at=now()-interval '61 seconds',reserved_tokens=1 WHERE id=$1",
    [claimed.step],
  );
  // Requests-per-minute delays (never fails) a queued run.
  await pool.query(
    `INSERT INTO threadline_execution_steps(id,user_id,run_id,step_key,attempt,status,started_at,reserved_tokens)
     SELECT gen_random_uuid(),$1,$2,'extract',n+10,'failed',now()-interval '5 seconds',1 FROM generate_series(1,$3::int) n`,
    [claimed.user_id, claimed.id, aiDefaults.requestsPerMinute],
  );
  assert.equal(await claim("gemini", waitingRun.id), null);
  assert.equal((await state(waitingRun.id)).status, "queued");
  await pool.query("DELETE FROM threadline_execution_steps WHERE run_id=$1 AND attempt>=10", [claimed.id]);
  const next = await claim("gemini", waitingRun.id);
  assert.ok(next);
  assert.equal(next.attempt, 1);
  await cancel(next.user_id, next.id);
  await fail(next, new ProviderQuotaError(172800));
  const cooldown = await pool.query(
    `SELECT provider_blocked_until > ${nextPacificMidnight} AS waited, status FROM threadline_runs WHERE id=$1`,
    [next.id],
  );
  assert.deepEqual(cooldown.rows[0], { waited: true, status: "cancelled" });
  const extra = await fixture();
  await assert.rejects(enqueueLive(extra), { code: "QUOTA_EXHAUSTED" });
  const { aiAvailability } = await import("./service");
  assert.equal((await aiAvailability(extra.user)).reason, "QUOTA_EXHAUSTED");
  await pool.query(
    "UPDATE threadline_runs SET provider_blocked_until=now()-interval '1 second',lease_expires_at=NULL WHERE id=$1",
    [next.id],
  );
  const fresh = await aiAvailability(extra.user);
  assert.deepEqual([fresh.enabled, fresh.limits?.daily_limit, fresh.limits?.remaining_today], [true, userDaily, userDaily]);
  // Seed only isolated reservation rows to exercise the application ceilings without dispatching.
  const seedReservations = (count: number, day: string) =>
    pool.query(
      `INSERT INTO threadline_execution_steps(id,user_id,run_id,step_key,attempt,status,started_at,reserved_tokens)
     SELECT gen_random_uuid(),$1,$2,'extract',n+1,'failed',${day},1 FROM generate_series(1,$3::int) n`,
      [extra.user, extraRun.id, count],
    );
  const extraRun = await enqueueLive(extra);
  await pool.query("UPDATE threadline_runs SET status='failed',completed_at=now(),error_code='PROVIDER_TRANSIENT' WHERE id=$1", [extraRun.id]);
  await seedReservations(userDaily, pacificMidnight);
  assert.equal((await aiAvailability(extra.user)).reason, "DAILY_QUOTA");
  await assert.rejects(
    (async () => {
      const another = randomUUID();
      await pool.query(
        "INSERT INTO threadline_source_revisions(id,user_id,document_id,revision,source_text) VALUES($1,$2,$3,2,'New note')",
        [another, extra.user, extra.doc],
      );
      await enqueueLive({ ...extra, source: another });
    })(),
    { code: "DAILY_QUOTA" },
  );
  await pool.query("DELETE FROM threadline_execution_steps WHERE run_id=$1", [
    extraRun.id,
  ]);
  await seedReservations(projectDaily, pacificMidnight);
  await assert.rejects(enqueueLive(await fixture()), { code: "PROJECT_DAILY_QUOTA" });
  await pool.query(
    `UPDATE threadline_execution_steps SET started_at=${pacificMidnight}-interval '1 day' WHERE run_id=$1`,
    [extraRun.id],
  );
  const closing = await enqueueLive(await fixture());
  await pool.query("DELETE FROM threadline_execution_steps WHERE run_id=$1", [
    extraRun.id,
  ]);
  const queueOwner = await fixture();
  for (let revision = 2; revision <= 2 + userQueue; revision++) {
    const another = randomUUID();
    await pool.query(
      "INSERT INTO threadline_source_revisions(id,user_id,document_id,revision,source_text) VALUES($1,$2,$3,$4,'Other note')",
      [another, queueOwner.user, queueOwner.doc, revision],
    );
    const submit = enqueueLive({ ...queueOwner, source: another });
    if (revision === 2 + userQueue)
      await assert.rejects(submit, { code: "QUEUE_FULL" });
    else await submit;
  }
  // Turning AI off fails queued work without recording a dispatch or reading the key.
  process.env.THREADLINE_AI_ENABLED = "false";
  assert.equal((await aiAvailability(extra.user)).reason, "AI_DISABLED");
  await processOne(undefined, closing.id);
  assert.equal((await state(closing.id)).error_code, "AI_DISABLED");
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM threadline_execution_steps WHERE run_id=$1",
        [closing.id],
      )
    ).rows[0].n,
    0,
  );
  // Obvious nonsense is recorded truthfully without contacting the provider.
  process.env.THREADLINE_AI_ENABLED = "true";
  const nonsense = await fixture();
  const nonsenseSource = randomUUID();
  await pool.query(
    "INSERT INTO threadline_source_revisions(id,user_id,document_id,revision,source_text) VALUES($1,$2,$3,2,$4)",
    [nonsenseSource, nonsense.user, nonsense.doc, "asdfghjkl qwerty zxcvbn 123123 !!!"],
  );
  const rejectedRun = await enqueue(nonsense.user, nonsenseSource, randomUUID(), "gemini", 2);
  assert.deepEqual([rejectedRun.status, rejectedRun.error_code, rejectedRun.production_dispatched_at], ["failed", "INPUT_UNCLEAR", null]);
  const rejectedSteps = (await pool.query("SELECT step_key,status,reserved_tokens FROM threadline_execution_steps WHERE run_id=$1", [rejectedRun.id])).rows;
  assert.deepEqual(rejectedSteps, [{ step_key: "validate_source", status: "failed", reserved_tokens: null }]);
  const rejectedEvents = (await pool.query("SELECT event_type,payload FROM threadline_execution_events WHERE run_id=$1 ORDER BY sequence", [rejectedRun.id])).rows;
  assert.deepEqual(rejectedEvents.map((e) => e.event_type), ["queued", "step_started", "step_failed", "failed"]);
  assert.equal(rejectedEvents[3].payload.provider_contacted, false);
  assert.equal((await enqueue(nonsense.user, nonsenseSource, randomUUID(), "gemini", 2)).id, rejectedRun.id);
  assert.equal((await pool.query("SELECT source_text FROM threadline_source_revisions WHERE id=$1", [nonsenseSource])).rows[0].source_text, "asdfghjkl qwerty zxcvbn 123123 !!!");
  assert.equal((await transaction((c) => geminiUsage(c, nonsense.user))).user_daily, 0, "rejections are not charged");
  process.env.THREADLINE_AI_ENABLED = "false";
  console.log(
    "PASS: single AI switch, pilot access, single-use dispatch, revision deduplication, RPM/TPM delays, Pacific daily user/project ceilings, queue limit, 429 cooldown, availability limits, disabled AI and provider-free nonsense rejection",
  );
  console.log(
    "PASS: concurrent enqueue/claims/event sequences; actual child SIGKILL at provider wait and blocked persistence; lease reconciliation, duplicate recovery, cancellation/stale fencing, bounded retry/exhaustion and atomic rollback",
  );
} finally {
  for (const c of children)
    if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
}
