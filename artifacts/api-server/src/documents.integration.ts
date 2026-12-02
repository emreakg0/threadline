import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every table/fixture lives in a new schema; no shared-schema migrations or OAuth calls.
const schema = `capture_test_${randomUUID().replaceAll("-", "")}`;
process.env.PGOPTIONS = `-c search_path=${schema}`;
process.env.APP_ORIGIN = "http://localhost:5173";
const { pool } = await import("@workspace/db");
const { default: app } = await import("./app");
let server: ReturnType<typeof app.listen> | undefined;
const users = [`capture-${randomUUID()}`, `capture-${randomUUID()}`];
const tokens = [
  randomBytes(32).toString("hex"),
  randomBytes(32).toString("hex"),
];
let base = "";
const headers = (owner = 0) => ({
  cookie: `focus_session=${tokens[owner]}`,
  origin: process.env.APP_ORIGIN!,
  "Content-Type": "application/json",
});
type TestJson = {
  status: string;
  events: { payload: unknown }[];
  runs: { id: string }[];
  source_text: string;
  id: string;
  version: number;
  source: { id: string; source_text: string; revision: number };
  archived_at: string | null;
  documents: { id: string }[];
  revisions: unknown[];
  collections: { id: string; name: string }[];
  tags: string[];
  blocks: {
    id: string;
    content: string;
    review_state: string;
    edited_at: string | null;
    evidence: unknown[];
  }[];
};
const request = (path: string, method = "GET", body?: unknown, owner = 0) =>
  fetch(base + path, {
    method,
    headers: headers(owner),
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as Promise<Omit<Response, "json"> & { json(): Promise<TestJson> }>;
try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  const migration = spawnSync(
    process.execPath,
    [new URL("../../../lib/db/scripts/migrate.mjs", import.meta.url).pathname],
    { env: process.env, encoding: "utf8", timeout: 60000 },
  );
  assert.equal(
    migration.status,
    0,
    "Isolated migrations failed (details suppressed)",
  );
  for (let i = 0; i < 2; i++) {
    await pool.query("INSERT INTO focus_users VALUES ($1,$2,$3)", [
      users[i],
      "Capture QA",
      "test@example.invalid",
    ]);
    await pool.query(
      "INSERT INTO focus_sessions VALUES ($1,$2,now()+interval '1 hour')",
      [createHash("sha256").update(tokens[i]).digest("hex"), users[i]],
    );
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.on("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}/api`;
  assert.equal((await fetch(base + "/documents")).status, 401);
  const id = randomUUID();
  const body = {
    id,
    title: "Meeting notes",
    source_text: "  Original source.\nDecide later. 🧵  ",
  };
  assert.equal(
    (
      await fetch(base + "/documents", {
        method: "POST",
        headers: { ...headers(), origin: "https://hostile.invalid" },
        body: JSON.stringify(body),
      })
    ).status,
    403,
  );
  for (const invalid of [
    null,
    [],
    {},
    { ...body, title: 7 },
    { ...body, title: " " },
    { ...body, title: "x".repeat(301) },
    { ...body, source_text: "" },
    { ...body, source_text: "x".repeat(20001) },
    { ...body, source_text: "\0" },
    { ...body, source_text: "\uD800" },
    { ...body, id: "bad" },
    { ...body, user_id: users[1] },
  ]) {
    assert.equal((await request("/documents", "POST", invalid)).status, 400);
  }
  assert.equal(
    (
      await request("/documents", "POST", {
        ...body,
        source_text: "\u0001".repeat(20000),
      })
    ).status,
    413,
  );
  let response = await request("/documents", "POST", body);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const initial = await response.json();
  assert.equal(initial.version, 1);
  assert.equal(initial.source.source_text, body.source_text);
  assert.equal(initial.source.revision, 1);
  response = await request("/documents", "POST", body);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, id);
  assert.equal(
    (
      await request("/documents", "POST", {
        ...body,
        source_text: "Different retry",
      })
    ).status,
    409,
  );
  assert.equal((await request("/documents", "POST", body, 1)).status, 409);
  assert.equal((await request("/documents")).status, 200);
  assert.equal(
    (await (await request("/documents")).json()).documents[0].id,
    id,
  );
  assert.deepEqual(
    (await (await request("/documents", "GET", undefined, 1)).json()).documents,
    [],
  );
  for (const suffix of ["", "/revisions", "/revisions/1"])
    assert.equal(
      (await request(`/documents/${id}${suffix}`, "GET", undefined, 1)).status,
      404,
    );
  assert.equal(
    (
      await request(
        `/documents/${id}`,
        "PATCH",
        { version: 1, title: "Intruder" },
        1,
      )
    ).status,
    404,
  );
  for (const invalid of [
    { version: "1", title: "Bad" },
    { version: 0, title: "Bad" },
    { version: 1 },
    { version: 1, archived: "yes" },
    { version: 1, source_text: null },
    { version: 1, title: "" },
    { version: 1, collection_id: "invalid" },
    { version: 1, tags: [null] },
  ])
    assert.equal(
      (await request(`/documents/${id}`, "PATCH", invalid)).status,
      400,
    );
  assert.equal((await request("/documents?offset=-1")).status, 400);
  assert.equal((await request("/documents?archived=maybe")).status, 400);
  assert.equal((await request("/documents/not-an-id")).status, 400);
  assert.equal((await request(`/documents/${id}/revisions/0`)).status, 400);
  const updates = await Promise.all(
    ["Edited A", "Edited B"].map((source_text) =>
      request(`/documents/${id}`, "PATCH", {
        version: 1,
        title: "Edited title",
        source_text,
      }),
    ),
  );
  assert.deepEqual(updates.map((r) => r.status).sort(), [200, 409]);
  const current = await (await request(`/documents/${id}`)).json();
  assert.equal(current.version, 2);
  assert.equal(current.source.revision, 2);
  assert.equal(
    (await (await request(`/documents/${id}/revisions/1`)).json()).source_text,
    body.source_text,
  );
  assert.equal(
    (await (await request(`/documents/${id}/revisions`)).json()).revisions
      .length,
    2,
  );
  await assert.rejects(
    pool.query(
      "UPDATE threadline_source_revisions SET source_text=$1 WHERE document_id=$2",
      ["overwrite", id],
    ),
    (e: { code: string }) => e.code === "23514",
  );
  // A revision write failure must roll back title/version changes in the same transaction.
  await pool.query(`CREATE FUNCTION reject_capture_revision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected test storage failure' USING ERRCODE='08006'; END $$;
    CREATE TRIGGER reject_capture_revision BEFORE INSERT ON threadline_source_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_capture_revision()`);
  assert.equal(
    (
      await request(`/documents/${id}`, "PATCH", {
        version: 2,
        title: "Must roll back",
        source_text: "Failed write",
      })
    ).status,
    503,
  );
  await pool.query(
    "DROP TRIGGER reject_capture_revision ON threadline_source_revisions; DROP FUNCTION reject_capture_revision()",
  );
  const afterFailure = await (await request(`/documents/${id}`)).json();
  assert.equal(afterFailure.version, 2);
  assert.equal(afterFailure.source.source_text, current.source.source_text);
  response = await request(`/documents/${id}`, "PATCH", {
    version: 2,
    title: "Only rename",
    source_text: current.source.source_text,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).source.revision, 2);
  assert.equal(
    (await request(`/documents/${id}`, "PATCH", { version: 2, archived: true }))
      .status,
    409,
  );
  response = await request(`/documents/${id}`, "PATCH", {
    version: 3,
    archived: true,
  });
  assert.equal(response.status, 200);
  assert.ok((await response.json()).archived_at);
  assert.deepEqual((await (await request("/documents")).json()).documents, []);
  assert.equal(
    (await (await request("/documents?archived=true")).json()).documents[0].id,
    id,
  );
  response = await request(`/documents/${id}`, "PATCH", {
    version: 4,
    archived: false,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).archived_at, null);
  const organization = "/documents/organization";
  const collection = await (
    await request(organization, "POST", { name: "Research" })
  ).json();
  const foreign = await (
    await request(organization, "POST", { name: "Private" }, 1)
  ).json();
  assert.deepEqual((await (await request(organization)).json()).collections, [
    { id: collection.id, name: "Research" },
  ]);
  const path = "/documents/" + id;
  assert.equal(
    (await request(path, "PATCH", { version: 5, collection_id: foreign.id }))
      .status,
    404,
  );
  response = await request(path, "PATCH", {
    version: 5,
    collection_id: collection.id,
    tags: [" planning ", "team", "planning"],
  });
  assert.equal(response.status, 200);
  const organized = await response.json();
  assert.deepEqual(organized.tags, ["planning", "team"]);
  assert.equal(organized.source.revision, 2);
  const filters = new URLSearchParams({
    q: current.source.source_text.toUpperCase(),
    tag: "planning",
    collection: collection.id,
  });
  assert.equal(
    (await (await request("/documents?" + filters)).json()).documents[0].id,
    id,
  );
  assert.deepEqual(
    (await (await request("/documents?" + filters, "GET", undefined, 1)).json())
      .documents,
    [],
  );
  assert.deepEqual(
    (await (await request("/documents?q=%25")).json()).documents,
    [],
  );
  assert.equal((await request("/documents?q=one&q=two")).status, 400);

  const block = randomUUID();
  await pool.query(
    `INSERT INTO threadline_knowledge_blocks(id,user_id,document_id,kind,position,content,uncertainty_reason)
     VALUES ($1,$2,$3,'note',0,'Original source.','Test uncertainty')`,
    [block, users[0], id],
  );
  await pool.query(
    `INSERT INTO threadline_block_evidence(id,user_id,block_id,document_id,source_revision_id,quote,start_offset,end_offset)
     VALUES ($1,$2,$3,$4,$5,'Original source.',2,18)`,
    [randomUUID(), users[0], block, id, initial.source.id],
  );
  const blocks = path + "/blocks";
  const blockPath = blocks + "/" + block;
  const [before] = (
    await (await request(blocks + "?kind=note&state=needs_review")).json()
  ).blocks;
  assert.equal(before.id, block);
  assert.equal(before.edited_at, null);
  assert.equal((await request(blocks, "GET", undefined, 1)).status, 404);
  assert.equal(
    (
      await request(
        blockPath,
        "PATCH",
        { version: 1, review_state: "confirmed" },
        1,
      )
    ).status,
    404,
  );
  assert.equal(
    (await request(blockPath, "PATCH", { version: 1, evidence: [] })).status,
    400,
  );
  const reviews = await Promise.all(
    ["Confirmed text A", "Confirmed text B"].map((content) =>
      request(blockPath, "PATCH", {
        version: 1,
        content,
        review_state: "confirmed",
      }),
    ),
  );
  assert.deepEqual(reviews.map((result) => result.status).sort(), [200, 409]);
  const [confirmed] = (
    await (await request(blocks + "?state=confirmed")).json()
  ).blocks;
  assert.ok(confirmed.edited_at);
  assert.deepEqual(confirmed.evidence, before.evidence);
  assert.equal(
    (
      await request(blockPath, "PATCH", {
        version: 2,
        review_state: "dismissed",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(blockPath, "PATCH", {
        version: 3,
        content: "Revised wording",
      })
    ).status,
    200,
  );
  const [reopened] = (
    await (await request(blocks + "?state=needs_review")).json()
  ).blocks;
  assert.equal(reopened.content, "Revised wording");
  assert.deepEqual(reopened.evidence, before.evidence);
  assert.equal(
    (await (await request("/documents?review=true")).json()).documents[0].id,
    id,
  );
  const { extract } = await import("./extraction/service");
  const extractionBody = {
    source_revision_id: initial.source.id,
    idempotency_key: randomUUID(),
  };
  assert.deepEqual(await (await request("/extractions/availability")).json(), {
    enabled: false,
    reason: "AI_DISABLED",
  });
  assert.equal(
    (await request("/extractions", "POST", extractionBody)).status,
    503,
  );
  const recorded = await extract(
    users[0],
    initial.source.id,
    extractionBody.idempotency_key,
    "mock",
  );
  assert.equal(
    (await request("/extractions/" + recorded.id, "GET", undefined, 1)).status,
    404,
  );
  for (const suffix of ["/events", "/steps", "/progress"])
    assert.equal(
      (
        await request(
          "/extractions/" + recorded.id + suffix,
          "GET",
          undefined,
          1,
        )
      ).status,
      404,
    );
  assert.equal(
    (await request("/extractions/" + recorded.id + "/cancel", "POST", {}, 1))
      .status,
    404,
  );

  const recordedEvents = await (
    await request("/extractions/" + recorded.id + "/events")
  ).json();
  assert.equal(recordedEvents.events.length, 1);
  assert.equal(
    (await request("/extractions/" + recorded.id + "/events?since_sequence=-1"))
      .status,
    400,
  );
  assert.deepEqual(
    (await (await request("/extractions", "GET", undefined, 1)).json()).runs,
    [],
  );
  // Historical planning traces are read from storage without validating old provider output.
  const historicalId = randomUUID();
  const dispatchedHistoricalId = randomUUID();
  const { transaction, appendEvent } = await import("./extraction/lifecycle");
  await transaction(async (c) => {
    await c.query(
      `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,
          pipeline_version,schema_version,provider,model,prompt_version,status,error_code,started_at,completed_at)
       VALUES($1::uuid,$2,$3,$4,$1::uuid::text,'plan-2',2,'mock','gemini-3.5-flash-lite','grounded-plan-3',
              'failed','EVIDENCE_MISMATCH',now(),now())`,
      [historicalId, users[0], initial.source.id, id],
    );
    await appendEvent(c, historicalId, "failed", { code: "EVIDENCE_MISMATCH" });
    await c.query(
      `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,
          pipeline_version,schema_version,provider,model,prompt_version,status,error_code,production_consented_at,production_dispatched_at,started_at,completed_at)
       VALUES($1::uuid,$2,$3,$4,$1::uuid::text,'plan-2',2,'gemini','gemini-3.5-flash-lite','grounded-plan-6',
              'failed','PROVIDER_FAILED',now(),now(),now(),now())`,
      [dispatchedHistoricalId, users[0], initial.source.id, id],
    );
  });
  // A fresh HTTP server reads persisted data, not process-local document state.
  await new Promise<void>((resolve, reject) =>
    server!.close((e) => (e ? reject(e) : resolve())),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server!.on("listening", resolve));
  const restarted = server.address();
  assert.ok(restarted && typeof restarted !== "string");
  base = `http://127.0.0.1:${restarted.port}/api`;
  assert.deepEqual(
    await (await request("/extractions/" + recorded.id + "/events")).json(),
    recordedEvents,
  );
  const historicalPath = "/extractions/" + historicalId;
  const { run: historical } = (await (
    await request(historicalPath)
  ).json()) as unknown as {
    run: {
      prompt_version: string;
      error_code: string;
      document_title?: string | null;
      provider_dispatched?: boolean;
    };
  };
  assert.equal(historical.prompt_version, "grounded-plan-3");
  assert.equal(historical.error_code, "EVIDENCE_MISMATCH");
  assert.equal(historical.document_title, "Only rename");
  assert.equal(historical.provider_dispatched, false);
  const { run: dispatchedHistorical } = (await (
    await request("/extractions/" + dispatchedHistoricalId)
  ).json()) as unknown as {
    run: {
      document_title?: string | null;
      provider_dispatched?: boolean;
    };
  };
  assert.equal(dispatchedHistorical.document_title, "Only rename");
  assert.equal(dispatchedHistorical.provider_dispatched, true);
  const listedRuns = (await (await request("/extractions")).json()) as unknown as {
    runs: {
      id: string;
      document_title?: string | null;
      source_revision?: number | null;
      provider_dispatched?: boolean;
    }[];
  };
  const listedHistorical = listedRuns.runs.find((item) => item.id === historicalId);
  assert.equal(listedHistorical?.document_title, "Only rename");
  assert.equal(listedHistorical?.source_revision, 1);
  assert.equal(listedHistorical?.provider_dispatched, false);
  const listedDispatched = listedRuns.runs.find((item) => item.id === dispatchedHistoricalId);
  assert.equal(listedDispatched?.document_title, "Only rename");
  assert.equal(listedDispatched?.provider_dispatched, true);
  const historicalEvents = await (
    await request(historicalPath + "/events")
  ).json();
  assert.deepEqual(
    historicalEvents.events.map((e) => e.payload),
    [{ code: "EVIDENCE_MISMATCH" }],
  );
  const persisted = await (await request(`/documents/${id}`)).json();
  assert.equal(persisted.version, 6);
  assert.equal(persisted.source.revision, 2);
  assert.deepEqual(persisted.tags, ["planning", "team"]);
  assert.deepEqual((await (await request(blocks)).json()).blocks, [reopened]);
  const { processOne } = await import("./extraction/worker");
  const plan = "/plans/" + id;
  assert.equal((await request(plan, "GET", undefined, 1)).status, 404);
  assert.equal(
    (
      await request("/extractions", "POST", {
        ...extractionBody,
        schema_version: 2,
      })
    ).status,
    503,
  );
  const run = await extract(
    users[0],
    initial.source.id,
    randomUUID(),
    "mock",
    2,
  );
  assert.equal(
    (await (await request("/extractions/" + run.id + "/progress")).json())
      .status,
    "queued",
  );
  assert.equal(
    (await request("/extractions/" + run.id + "/progress", "GET", undefined, 1))
      .status,
    404,
  );
  const quote = "Decide later.";
  const start = [...body.source_text.slice(0, body.source_text.indexOf(quote))]
    .length;
  const proposal = {
    kind: "action",
    content: "Make a decision",
    uncertainty_reason: "Date is unknown",
    proposal: {
      description: null,
      category: "Planning",
      deadline_phrase: "later",
      suggested_priority: null,
    },
    evidence: [quote],
  };
  await processOne(
    {
      mode: "mock",
      generate: async () =>
        JSON.stringify({ schema_version: 2, blocks: [proposal] }),
    },
    run.id,
  );
  const {
    actions: [action],
  } = (await (await request(plan)).json()) as unknown as {
    actions: {
      id: string;
      schedule: string;
      due_date: string | null;
      evidence: { quote: string; start: number; end: number }[];
      task: unknown;
    }[];
  };
  assert.equal(
    (
      (await (
        await request("/extractions/" + run.id + "/progress")
      ).json()) as unknown as { action_count: number }
    ).action_count,
    1,
  );
  const emptyDoc = (await (
    await request("/documents", "POST", {
      id: randomUUID(),
      title: "Observation only",
      source_text: "It rained this morning.",
    })
  ).json()) as unknown as { source: { id: string } };
  const emptyRun = await extract(
    users[0],
    emptyDoc.source.id,
    randomUUID(),
    "mock",
    2,
  );
  await processOne(
    {
      mode: "mock",
      generate: async () => JSON.stringify({ schema_version: 2, blocks: [] }),
    },
    emptyRun.id,
  );
  const emptyProgress = (await (
    await request("/extractions/" + emptyRun.id + "/progress")
  ).json()) as unknown as { status: string; action_count: number };
  assert.equal(emptyProgress.status, "succeeded");
  assert.equal(emptyProgress.action_count, 0);
  assert.equal(action.schedule, "unresolved");
  assert.equal(action.due_date, null);
  assert.equal(action.evidence[0].quote, quote);
  assert.equal(action.evidence[0].start, start);
  assert.equal(action.evidence[0].end, start + quote.length);
  assert.equal(action.task, null);
  const actionPath = plan + "/" + action.id;
  const convert = actionPath + "/convert";
  const project = randomUUID(),
    foreignProject = randomUUID();
  await pool.query(
    "INSERT INTO focus_projects(id,user_id,name) VALUES ($1,$2,'Planning'),($3,$4,'Foreign')",
    [project, users[0], foreignProject, users[1]],
  );
  const approval = {
    version: 1,
    title: "Decide on meeting follow-up",
    description: "Review the notes first.",
    category: "Planning",
    project_id: project,
    priority: "medium",
    schedule: "scheduled",
    due_date: "2028-02-29",
    state: "confirmed",
  };
  assert.equal((await request(actionPath, "PATCH", approval, 1)).status, 404);
  assert.equal(
    (
      await request(actionPath, "PATCH", {
        ...approval,
        project_id: foreignProject,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(actionPath, "PATCH", {
        ...approval,
        due_date: "2027-02-29",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(actionPath, "PATCH", {
        ...approval,
        schedule: "unresolved",
        due_date: null,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(blocks + "/" + action.id, "PATCH", {
        version: 1,
        review_state: "confirmed",
      })
    ).status,
    404,
  );
  assert.equal(
    (await request(convert, "POST", { version: 1, confirm: true })).status,
    409,
  );
  const edits = await Promise.all(
    [approval, { ...approval, description: "Read the source." }].map(
      (payload) => request(actionPath, "PATCH", payload),
    ),
  );
  assert.deepEqual(edits.map((response) => response.status).sort(), [204, 409]);
  assert.equal(
    (await request(convert, "POST", { version: 1, confirm: true })).status,
    409,
  );
  assert.equal(
    (await request(convert, "POST", { version: 2, confirm: false })).status,
    400,
  );
  assert.equal(
    (await request(convert, "POST", { version: 2, confirm: true }, 1)).status,
    404,
  );

  await pool.query(`CREATE FUNCTION reject_plan_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected fixture failure'; END $$;
    CREATE TRIGGER reject_plan_link BEFORE INSERT ON threadline_action_task_links FOR EACH ROW EXECUTE FUNCTION reject_plan_link()`);
  assert.equal(
    (await request(convert, "POST", { version: 2, confirm: true })).status,
    500,
  );
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM focus_tasks")).rows[0].n,
    0,
  );
  await pool.query(
    "DROP TRIGGER reject_plan_link ON threadline_action_task_links",
  );
  const queuedBeforeArchive = await extract(
    users[0],
    initial.source.id,
    randomUUID(),
    "mock",
    2,
  );
  const archive = { version: 6, archived: true };
  assert.equal((await request(path, "PATCH", archive)).status, 200);
  assert.equal(
    (await request(plan, "POST", { id: randomUUID(), title: "Blocked draft" }))
      .status,
    409,
  );
  assert.equal(
    (await request(convert, "POST", { version: 2, confirm: true })).status,
    409,
  );
  let dispatched = false;
  await processOne(
    {
      mode: "mock",
      generate: async () => {
        dispatched = true;
        return "{}";
      },
    },
    queuedBeforeArchive.id,
  );
  assert.equal(dispatched, false);
  assert.equal(
    (
      await pool.query("SELECT error_code FROM threadline_runs WHERE id=$1", [
        queuedBeforeArchive.id,
      ])
    ).rows[0].error_code,
    "DOCUMENT_ARCHIVED",
  );
  await assert.rejects(
    extract(users[0], initial.source.id, randomUUID(), "mock", 2),
    { code: "DOCUMENT_ARCHIVED" },
  );
  assert.equal(
    (await request(path, "PATCH", { version: 7, archived: false })).status,
    200,
  );
  const converted = await Promise.all(
    [1, 2].map(() => request(convert, "POST", { version: 2, confirm: true })),
  );
  assert.deepEqual(
    converted.map((response) => response.status).sort(),
    [200, 201],
  );
  const receipts = await Promise.all(
    converted.map(
      async (response) =>
        (await response.json()) as unknown as { task_id: string },
    ),
  );
  assert.equal(receipts[0].task_id, receipts[1].task_id);
  const taskId = receipts[0].task_id;
  assert.equal(
    (
      await pool.query(
        "SELECT title,to_char(due_date,'YYYY-MM-DD') AS date FROM focus_tasks WHERE id=$1",
        [taskId],
      )
    ).rows[0].date,
    approval.due_date,
  );
  assert.equal(
    (
      await request(
        "/tasks/" + taskId,
        "PATCH",
        { status: "done", title: "Foreign", priority: "low", version: 1 },
        1,
      )
    ).status,
    409,
  );
  assert.deepEqual(
    await (await request("/tasks", "GET", undefined, 1)).json(),
    [],
  );
  assert.equal((await request("/tasks/" + taskId, "DELETE")).status, 204);
  assert.deepEqual(
    await (
      await request(convert, "POST", { version: 2, confirm: true })
    ).json(),
    { task_id: null, created: false },
  );

  const manual = { id: randomUUID(), title: "A manual next step" };
  assert.equal((await request(plan, "POST", manual)).status, 201);
  assert.equal((await request(plan, "POST", manual)).status, 200);
  assert.equal(
    (await request(plan, "POST", { id: randomUUID(), title: "Foreign" }, 1))
      .status,
    404,
  );
  const manualPath = plan + "/" + manual.id;
  assert.equal(
    (
      await request(manualPath, "PATCH", {
        ...approval,
        title: manual.title,
        schedule: "unscheduled",
        due_date: null,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await request(manualPath + "/convert", "POST", {
        version: 2,
        confirm: true,
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM focus_tasks WHERE due_date IS NULL",
      )
    ).rows[0].n,
    1,
  );

  // Explicit, consent-based regeneration for failed v2 Action Plans (Math 152 regression).
  const math152Source =
    "Math 152 Calc 2 Final, I have a final for 01:640:152 - Calculus II for the Mathematical and Physical Sciences, i need to study for it, and I kind of forgot some of the older topics.";
  const math152Doc = (await (
    await request("/documents", "POST", {
      id: randomUUID(),
      title: "Math 152 Calc 2 Final",
      source_text: math152Source,
    })
  ).json()) as unknown as { id: string; source: { id: string } };
  process.env.THREADLINE_AI_ENABLED = "true";
  process.env.GEMINI_API_KEY = "offline-v2-regeneration-fixture";
  process.env.THREADLINE_AI_ALLOWED_EMAILS = "*";
  const math152PlanOutput = {
    schema_version: 2,
    blocks: [
      {
        kind: "action",
        content: "List forgotten older Calculus II topics from the 01:640:152 syllabus",
        uncertainty_reason: "Specific chapters and final exam date are not in the brain dump.",
        evidence: [
          "I have a final for 01:640:152 - Calculus II for the Mathematical and Physical Sciences, i need to study for it, and I kind of forgot some of the older topics.",
        ],
        proposal: {
          description: "Identify which earlier topics need review before practicing.",
          category: "Coursework",
          suggested_priority: "high",
          deadline_phrase: null,
        },
      },
      {
        kind: "action",
        content: "Practice representative problems on the oldest forgotten topic",
        uncertainty_reason: null,
        evidence: ["I kind of forgot some of the older topics."],
        proposal: {
          description: "Start with the earliest forgotten topic and check solutions.",
          category: "Coursework",
          suggested_priority: "medium",
          deadline_phrase: null,
        },
      },
    ],
  };
  const { ENDPOINT: geminiEndpoint, gemini: geminiAdapter } = await import("./extraction/gemini");
  const realFetch = globalThis.fetch;
  let v2Calls = 0;
  globalThis.fetch = (input, init) => {
    if (String(input) === geminiEndpoint) {
      v2Calls++;
      if (v2Calls === 1) return Promise.resolve(new Response("", { status: 503 }));
      return Promise.resolve(
        Response.json({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify(math152PlanOutput) }] },
            },
          ],
        }),
      );
    }
    return realFetch(input, init);
  };
  try {
    const attempt1Res = await request("/extractions", "POST", {
      source_revision_id: math152Doc.source.id,
      idempotency_key: randomUUID(),
      schema_version: 2,
      consent: true,
    });
    assert.equal(attempt1Res.status, 202);
    const attempt1 = (await attempt1Res.json()) as unknown as { id: string; status: string };
    assert.equal(await processOne(geminiAdapter, attempt1.id), true);
    const attempt1Run = (await (
      await request("/extractions/" + attempt1.id)
    ).json()) as unknown as { run: { status: string; error_code: string } };
    assert.equal(attempt1Run.run.status, "failed");
    assert.equal(attempt1Run.run.error_code, "PROVIDER_TRANSIENT");
    // Without regenerate: true, resubmitting returns the failed run rather than silently re-running.
    const dedup = (await (
      await request("/extractions", "POST", {
        source_revision_id: math152Doc.source.id,
        idempotency_key: randomUUID(),
        schema_version: 2,
        consent: true,
      })
    ).json()) as unknown as { id: string };
    assert.equal(dedup.id, attempt1.id);
    // Consent is required for regeneration.
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: math152Doc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: false,
          regenerate: true,
        })
      ).status,
      400,
    );
    // Quota limits apply to regeneration.
    process.env.THREADLINE_AI_USER_DAILY = "1";
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: math152Doc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: true,
          regenerate: true,
        })
      ).status,
      429,
    );
    delete process.env.THREADLINE_AI_USER_DAILY;
    // Explicit consented regeneration creates a linked retry_of run without altering source or prior run history.
    const attempt2Res = await request("/extractions", "POST", {
      source_revision_id: math152Doc.source.id,
      idempotency_key: randomUUID(),
      schema_version: 2,
      consent: true,
      regenerate: true,
    });
    assert.equal(attempt2Res.status, 202);
    const attempt2 = (await attempt2Res.json()) as unknown as { id: string; retry_of: string | null };
    assert.notEqual(attempt2.id, attempt1.id);
    assert.equal(attempt2.retry_of, attempt1.id);
    // DB partial unique index blocks concurrent active/succeeded Gemini v2 runs on the same revision.
    await assert.rejects(
      pool.query(
        `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,pipeline_version,schema_version,provider,model,prompt_version,status)
         SELECT gen_random_uuid(),user_id,source_revision_id,document_id,$1,pipeline_version,schema_version,provider,model,prompt_version,'queued'
         FROM threadline_runs WHERE id=$2`,
        [randomUUID(), attempt2.id],
      ),
      { code: "23505" },
    );
    assert.equal(await processOne(geminiAdapter, attempt2.id), true);
    const attempt2Progress = (await (
      await request("/extractions/" + attempt2.id + "/progress")
    ).json()) as unknown as { status: string; action_count: number; source_revision_id: string; retry_of: string | null };
    assert.equal(attempt2Progress.status, "succeeded");
    assert.equal(attempt2Progress.action_count, 2);
    assert.equal(attempt2Progress.source_revision_id, math152Doc.source.id);
    assert.equal(attempt2Progress.retry_of, attempt1.id);
    const math152Plan = (await (
      await request("/plans/" + math152Doc.id)
    ).json()) as unknown as { actions: { title: string }[] };
    assert.equal(math152Plan.actions.length, 2);
    // Regenerating after meaningful success is rejected at both API and DB levels.
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: math152Doc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: true,
          regenerate: true,
        })
      ).status,
      409,
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,pipeline_version,schema_version,provider,model,prompt_version,status)
         SELECT gen_random_uuid(),user_id,source_revision_id,document_id,$1,pipeline_version,schema_version,provider,model,prompt_version,'queued'
         FROM threadline_runs WHERE id=$2`,
        [randomUUID(), attempt2.id],
      ),
      { code: "23505" },
    );
    assert.equal(
      ((await (await request("/extractions/" + attempt1.id)).json()) as unknown as { run: { status: string } }).run.status,
      "failed",
    );
    assert.equal(v2Calls, 2);

    // Successful-but-empty v2 Action Plan (blocks: [] and summary-only) can be explicitly
    // regenerated with consent while preserving prior history, quota, and DB uniqueness.
    const emptySucceededSource =
      "Need to organize my Math 152 Calc 2 final notes before next week.";
    const emptySucceededDoc = (await (
      await request("/documents", "POST", {
        id: randomUUID(),
        title: "Empty-plan retry test",
        source_text: emptySucceededSource,
      })
    ).json()) as unknown as { id: string; source: { id: string } };
    const emptyResponses = [
      { schema_version: 2, blocks: [] },
      {
        schema_version: 2,
        blocks: [
          {
            kind: "summary",
            content: "Organizing Calc 2 final notes.",
            uncertainty_reason: null,
            evidence: [emptySucceededSource],
            proposal: null,
          },
        ],
      },
      {
        schema_version: 2,
        blocks: [
          {
            kind: "action",
            content: "Organize Math 152 Calc 2 final notes",
            uncertainty_reason: "Exact schedule is unspecified.",
            evidence: [emptySucceededSource],
            proposal: {
              description: "Group notes by topic before practicing.",
              category: "Coursework",
              suggested_priority: "medium",
              deadline_phrase: null,
            },
          },
        ],
      },
    ];
    let emptyAttemptCalls = 0;
    globalThis.fetch = (input, init) => {
      if (String(input) === geminiEndpoint) {
        const body = emptyResponses[emptyAttemptCalls++];
        return Promise.resolve(
          Response.json({
            candidates: [
              { finishReason: "STOP", content: { parts: [{ text: JSON.stringify(body) }] } },
            ],
          }),
        );
      }
      return realFetch(input, init);
    };

    const empty1 = (await (
      await request("/extractions", "POST", {
        source_revision_id: emptySucceededDoc.source.id,
        idempotency_key: randomUUID(),
        schema_version: 2,
        consent: true,
      })
    ).json()) as unknown as { id: string };
    assert.equal(await processOne(geminiAdapter, empty1.id), true);
    const empty1Progress = (await (
      await request("/extractions/" + empty1.id + "/progress")
    ).json()) as unknown as { status: string; action_count: number };
    assert.equal(empty1Progress.status, "succeeded");
    assert.equal(empty1Progress.action_count, 0);

    // Unflagged resubmission returns the existing run instead of re-running.
    assert.equal(
      (
        (await (
          await request("/extractions", "POST", {
            source_revision_id: emptySucceededDoc.source.id,
            idempotency_key: randomUUID(),
            schema_version: 2,
            consent: true,
          })
        ).json()) as unknown as { id: string }
      ).id,
      empty1.id,
    );
    // Consent and daily quota are enforced on empty-plan regeneration.
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: emptySucceededDoc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: false,
          regenerate: true,
        })
      ).status,
      400,
    );
    process.env.THREADLINE_AI_USER_DAILY = "3";
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: emptySucceededDoc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: true,
          regenerate: true,
        })
      ).status,
      429,
    );
    delete process.env.THREADLINE_AI_USER_DAILY;

    // Attempt 2: summary-only (still 0 actions) succeeds and keeps Attempt 1 history.
    const empty2 = (await (
      await request("/extractions", "POST", {
        source_revision_id: emptySucceededDoc.source.id,
        idempotency_key: randomUUID(),
        schema_version: 2,
        consent: true,
        regenerate: true,
      })
    ).json()) as unknown as { id: string; retry_of: string | null };
    assert.equal(empty2.retry_of, empty1.id);
    // Concurrent active regeneration while Attempt 2 is queued is blocked at DB & API level.
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: emptySucceededDoc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: true,
          regenerate: true,
        })
      ).status,
      409,
    );
    assert.equal(await processOne(geminiAdapter, empty2.id), true);
    const listAfterEmpty2 = (await (
      await request("/extractions?source_revision_id=" + emptySucceededDoc.source.id)
    ).json()) as unknown as { runs: { id: string; status: string; action_count: number | null }[] };
    assert.equal(listAfterEmpty2.runs.length, 2);
    assert.deepEqual(
      listAfterEmpty2.runs.map((r) => [r.id, r.status, r.action_count]),
      [
        [empty2.id, "succeeded", 0],
        [empty1.id, "succeeded", 0],
      ],
    );

    // Attempt 3: produces 1 action -> retry_of links to Attempt 2, then blocks further regeneration.
    const empty3Key = randomUUID();
    const empty3 = (await (
      await request("/extractions", "POST", {
        source_revision_id: emptySucceededDoc.source.id,
        idempotency_key: empty3Key,
        schema_version: 2,
        consent: true,
        regenerate: true,
      })
    ).json()) as unknown as { id: string; retry_of: string | null };
    assert.equal(empty3.retry_of, empty2.id);
    // Replaying the same regeneration key without regenerate=true returns 409 IDEMPOTENCY_CONFLICT;
    // replaying with regenerate=true returns the same run.
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: emptySucceededDoc.source.id,
          idempotency_key: empty3Key,
          schema_version: 2,
          consent: true,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        (await (
          await request("/extractions", "POST", {
            source_revision_id: emptySucceededDoc.source.id,
            idempotency_key: empty3Key,
            schema_version: 2,
            consent: true,
            regenerate: true,
          })
        ).json()) as unknown as { id: string }
      ).id,
      empty3.id,
    );
    assert.equal(await processOne(geminiAdapter, empty3.id), true);
    const empty3Progress = (await (
      await request("/extractions/" + empty3.id + "/progress")
    ).json()) as unknown as { status: string; action_count: number };
    assert.equal(empty3Progress.status, "succeeded");
    assert.equal(empty3Progress.action_count, 1);
    assert.equal(
      (
        await request("/extractions", "POST", {
          source_revision_id: emptySucceededDoc.source.id,
          idempotency_key: randomUUID(),
          schema_version: 2,
          consent: true,
          regenerate: true,
        })
      ).status,
      409,
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO threadline_runs(id,user_id,source_revision_id,document_id,idempotency_key,pipeline_version,schema_version,provider,model,prompt_version,status)
         SELECT gen_random_uuid(),user_id,source_revision_id,document_id,$1,pipeline_version,schema_version,provider,model,prompt_version,'queued'
         FROM threadline_runs WHERE id=$2`,
        [randomUUID(), empty3.id],
      ),
      { code: "23505" },
    );
    assert.equal(emptyAttemptCalls, 3);
  } finally {
    globalThis.fetch = realFetch;
    process.env.THREADLINE_AI_ENABLED = "false";
    delete process.env.GEMINI_API_KEY;
    delete process.env.THREADLINE_AI_ALLOWED_EMAILS;
  }

  console.log(
    "PASS: grounded v2 and manual plans, explicit review, date validation, isolation, archive guards, concurrent retries, rollback and deletion receipts",
  );
  console.log(
    "PASS: document persistence/restart, idempotent capture, owner isolation, input validation, concurrent edit conflicts, archive/restore, exact immutable source history, security headers/origin",
  );
  const exportDir = mkdtempSync(join(tmpdir(), "threadline-account-test-"));
  try {
    const accountTool = new URL("../../../lib/db/scripts/account-data.mjs", import.meta.url).pathname;
    const account = (...args: string[]) => spawnSync(process.execPath, [accountTool, ...args], {
      env: { ...process.env, THREADLINE_ACCOUNT_SUBJECT: users[0] },
      encoding: "utf8", timeout: 30_000,
    });
    const file = join(exportDir, "account.json");
    assert.equal(account("export", file).status, 0);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const exported = readFileSync(file, "utf8");
    const data = JSON.parse(exported);
    assert.deepEqual(data.focus_users.map((row: { id: string }) => row.id), [users[0]]);
    assert.ok(data.threadline_source_revisions.length > 1);
    assert.ok(data.threadline_plan_actions.length > 0);
    assert.ok(data.focus_tasks.length > 0);
    assert.ok(!exported.includes(users[1]) && !exported.includes("token_hash"));
    assert.equal(account("export", file).status, 1, "never overwrite an export");
    assert.equal(account("delete").status, 2, "require explicit deletion confirmation");
    assert.equal(account("delete", "--confirm-delete").status, 0);
    assert.equal((await request("/documents")).status, 401);
    assert.equal((await request("/documents", "GET", undefined, 1)).status, 200);
    assert.equal((await pool.query("SELECT id FROM focus_users")).rows[0].id, users[1]);
    console.log("PASS: owner-only private export and active-database erasure on disposable accounts");
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
  }
} finally {
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
}
