import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { documents } from "../documents-api";
import { WorkspaceIcon } from "../WorkspaceIcon";
import {
  getProgress, getThread, listThreads, submitProgress, threadsRoute, threadStatus,
  type ThreadEvent, type ThreadCommand, type ThreadDetail, type ThreadOperation, type ThreadProgress, type ThreadSummary,
} from "./data";
import { layoutThread, projectRoute } from "./layout";
import { ThreadGraph, ThreadList } from "./ThreadGraph";
import { ThreadContext, ThreadHistory, ThreadInspector } from "./ThreadInspector";
import "./action-threads.css";

function errorText(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 404) return "This Action Thread could not be found.";
    if (error.status === 401) return "Your session has expired. Sign in to continue.";
  }
  return "Action Threads could not be loaded. Try again.";
}

function ThreadIndex() {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [offset, setOffset] = useState<number | null>(0);
  const [paging, setPaging] = useState(true);
  const [error, setError] = useState("");
  const [request, requestPage] = useState({ offset: 0 });
  useEffect(() => {
    let current = true;
    void listThreads(request.offset).then((page) => {
      if (!current) return;
      setThreads((previous) => request.offset ? [...previous, ...page.threads] : page.threads);
      setOffset(page.next_offset);
      setPaging(false);
    }, (cause) => {
      if (!current) return;
      setPaging(false);
      setError(errorText(cause));
    });
    return () => { current = false; };
  }, [request]);

  function load(next: number) {
    setPaging(true);
    setError("");
    requestPage({ offset: next });
  }
  return <div className="tl-content tl-threads">
    <header className="tl-page-heading">
      <div><h1>Action Threads</h1><p>Review a branching plan and follow one step at a time.</p></div>
    </header>
    <p className="tl-thread-availability">
      <WorkspaceIcon name="branch" />
      <span>When generation is available, you can start an Action Thread from a saved Brain Dump.</span>
    </p>
    {error && <div className="tl-error" role="alert">{error}<button onClick={() => load(request.offset)}>Try again</button></div>}
    {paging && threads.length === 0 && <p role="status">Loading Action Threads…</p>}
    {!paging && !error && threads.length === 0 && <section className="tl-thread-empty">
      <span className="tl-thread-empty-icon"><WorkspaceIcon name="branch" /></span>
      <h2>No saved threads yet</h2>
      <a className="tl-text-link" href="#capture">Go to Brain Dump</a>
    </section>}
    {threads.length > 0 && <ul className="tl-thread-index">
      {threads.map((thread) => {
        const title = thread.plan_status === "needs_clarification"
          ? (thread.document_title ?? thread.goal?.text ?? "Untitled brain dump")
          : (thread.goal?.text ?? thread.document_title ?? "Untitled brain dump");
        return <li key={thread.id}>
          <a href={threadsRoute + "/" + thread.id}>
            <span className="tl-thread-index-icon"><WorkspaceIcon name="branch" /></span>
            <span>
              <strong>{title}</strong>
              <small>
                {thread.document_title && thread.document_title !== title ? `${thread.document_title} · ` : ""}
                {thread.source_revision !== undefined ? `Revision ${thread.source_revision} · ` : ""}
                {new Date(thread.created_at).toLocaleDateString(undefined, { dateStyle: "medium" })}
              </small>
            </span>
            <span className="tl-thread-status" data-state={thread.state}>{threadStatus(thread.state, thread.plan_status === "needs_clarification")}</span>
            <WorkspaceIcon name="arrow" />
          </a>
        </li>;
      })}
    </ul>}
    {threads.length > 0 && offset !== null && !error && <button disabled={paging} onClick={() => load(offset)}>
      {paging ? "Loading…" : "Load more threads"}
    </button>}
  </div>;
}

function ThreadWorkspace({ id }: { id: string }) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [snapshot, setSnapshot] = useState<ThreadProgress | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState<ThreadEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [retryCommand, setRetryCommand] = useState<ThreadCommand | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [view, setView] = useState<"graph" | "list" | null>(null);
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 760px)").matches);
  const [answer, setAnswer] = useState("");
  const [savingAnswer, setSavingAnswer] = useState(false);
  const [answerError, setAnswerError] = useState("");
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const inspector = useRef<HTMLHeadingElement>(null);
  const conflictNotice = useRef<HTMLDivElement>(null);
  const focusInspector = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const query = matchMedia("(max-width: 760px)");
    const change = () => setNarrow(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    let current = true;
    void Promise.all([getThread(id), getProgress(id)]).then(([thread, progress]) => {
      if (!current) return;
      setDetail(thread);
      setSnapshot(progress);
    }, (cause) => { if (current) setError(errorText(cause)); });
    return () => { current = false; };
  }, [id, attempt]);

  const active = snapshot?.active_next_steps[0];
  const selected = selection ?? active?.id ?? detail?.graph.entry_node_id ?? null;
  const version = snapshot?.progress.version;
  useEffect(() => {
    if (focusInspector.current) {
      focusInspector.current = false;
      (inspector.current ?? conflictNotice.current)?.focus();
    }
  }, [selected, version, notice]);

  async function update(command: ThreadCommand) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice("");
    let saved = false;
    try {
      await submitProgress(id, command);
      saved = true;
      const progress = await getProgress(id);
      if (!mounted.current) return;
      focusInspector.current = true;
      setRetryCommand(null);
      const event = progress.events[command.expected_version];
      if (event?.operation === command.operation && ["complete", "decide", "retry"].includes(event.operation))
        setConfirmed(event);
      setSelection(progress.progress.active_node_id ?? selected);
      setSnapshot(progress);
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 409) {
        setRetryCommand(null);
        try {
          const progress = await getProgress(id);
          if (!mounted.current) return;
          setSnapshot(progress);
          setSelection(null);
          setNotice("This thread changed elsewhere. The latest progress is shown. Review the active step before trying again.");
        } catch {
          if (!mounted.current) return;
          setError("This thread changed elsewhere. Reload progress to continue.");
        }
      } else {
        setRetryCommand(command);
        setNotice(saved
          ? "The update was saved. Retry to load the latest progress."
          : "The update could not be confirmed. Retry the same update safely.");
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function operate(operation: ThreadOperation) {
    if (snapshot && !retryCommand) void update({
      ...operation, expected_version: snapshot.progress.version, idempotency_key: crypto.randomUUID(),
    });
  }

  function select(id: string) {
    setSelection(id);
    requestAnimationFrame(() => inspector.current?.focus({ preventScroll: !narrow }));
  }

  async function saveClarification(event: React.FormEvent) {
    event.preventDefault();
    const text = answer.trim();
    if (!detail?.document_id || !text || savingAnswer) return;
    setSavingAnswer(true);
    setAnswerError("");
    try {
      const currentDoc = await documents.get(detail.document_id);
      if (currentDoc.archived_at) {
        setAnswerError("This brain dump is archived. Open it to restore before saving a new revision.");
        return;
      }
      const nextSource = currentDoc.source.source_text.trimEnd() + "\n\nClarification:\n" + text;
      if (nextSource.length > 20000) {
        setAnswerError("Adding this text exceeds the 20,000-character limit. Edit the brain dump directly instead.");
        return;
      }
      const updated = await documents.update(currentDoc.id, currentDoc.version, { source_text: nextSource });
      setAnswer("");
      setSavedRevision(updated.source.revision);
    } catch (cause) {
      setAnswerError(cause instanceof Error ? cause.message : "Could not save a new revision. Try revising the brain dump directly.");
    } finally {
      setSavingAnswer(false);
    }
  }

  if (error || !detail || !snapshot) return <div className="tl-content tl-threads">
    <a className="tl-text-link tl-thread-back" href={threadsRoute}>← All Action Threads</a>
    {error ? <div className="tl-error" role="alert">{error}
      <button onClick={() => { setError(""); setDetail(null); setSnapshot(null); setAttempt((value) => value + 1); }}>Reload thread</button>
    </div> : <p role="status">Loading Action Thread…</p>}
  </div>;

  const { graph } = detail;
  const { state } = snapshot.progress;
  const clarification = graph.status === "needs_clarification";
  const layout = layoutThread(graph);
  const route = projectRoute(graph, snapshot);
  const node = graph.nodes.find((item) => item.id === selected);
  const shown = view ?? (narrow ? "list" : "graph");
  const locked = busy || !!retryCommand;
  const graphProps = { graph, layout, route, selected, select };
  return <article className="tl-content tl-threads tl-thread-detail" aria-busy={busy}>
    <div className="tl-thread-topline">
      <a className="tl-text-link tl-thread-back" href={threadsRoute}>← All Action Threads</a>
      {detail.provider === "mock" && <span className="tl-thread-fixture">Mock data</span>}
    </div>
    <header className="tl-thread-heading">
      <div>
        <span className="tl-thread-status" data-state={state}>{threadStatus(state, clarification)}</span>
        <h1>
          {clarification
            ? (detail.document_title ?? graph.goal?.text ?? "Untitled brain dump")
            : (graph.goal?.text ?? detail.document_title ?? "Untitled brain dump")}
        </h1>
        {clarification && graph.goal?.text && detail.document_title && graph.goal.text !== detail.document_title && (
          <p className="tl-thread-subtitle">{graph.goal.text}</p>
        )}
      </div>
      {state === "pending" && <div className="tl-thread-buttons tl-thread-review">
        <button className="tl-thread-secondary" disabled={locked} onClick={() => operate({ operation: "reject" })}>Reject thread</button>
        {!clarification && <button className="tl-primary" disabled={locked} onClick={() => operate({ operation: "approve" })}>Approve thread</button>}
      </div>}
    </header>
    {notice && <div className="tl-thread-notice" role="alert" ref={conflictNotice} tabIndex={-1}>{notice}
      {retryCommand && <button className="tl-thread-secondary" disabled={busy} onClick={() => void update(retryCommand)}>Retry update</button>}
    </div>}
    {active && <div className="tl-thread-next" aria-live="polite">
      <WorkspaceIcon name="step" /><span><small>Next step</small><strong>{active.title}</strong></span>
      <button className="tl-thread-secondary" onClick={() => select(active.id)}>View active step</button>
    </div>}
    {graph.success_criteria.length > 0 && <details className="tl-thread-success">
      <summary>Success criteria · AI-suggested</summary>
      <ul>{graph.success_criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
    </details>}
    {clarification ? <section className="tl-thread-clarification">
      <h2>Questions to resolve</h2>
      <ul>{graph.missing_information.map((item, index) => <li key={index}>{item}</li>)}</ul>
      {detail.document_id && (
        <div className="tl-thread-clarify-actions">
          <a className="tl-text-link" href={"#capture/document/" + detail.document_id}>
            Revise original brain dump{detail.source_revision !== undefined ? ` (Revision ${detail.source_revision})` : ""}
          </a>
          {detail.source_archived ? (
            <p className="tl-thread-clarify-note">
              This brain dump is archived. Restore it before saving a new revision.
            </p>
          ) : (
            <form className="tl-thread-clarify-form" onSubmit={(event) => void saveClarification(event)}>
              <label htmlFor="tl-clarify-answer">
                Answer these questions to save a new brain dump revision
              </label>
              <textarea
                id="tl-clarify-answer"
                rows={3}
                maxLength={10000}
                value={answer}
                readOnly={savingAnswer}
                placeholder="Add the missing goal, scope, or details. Your original revision and this record remain unchanged."
                onChange={(event) => setAnswer(event.target.value)}
              />
              <div className="tl-thread-buttons">
                <button type="submit" className="tl-primary" disabled={savingAnswer || !answer.trim()}>
                  {savingAnswer ? "Saving revision…" : "Save as new revision"}
                </button>
              </div>
              {answerError && <p className="tl-error" role="alert">{answerError}</p>}
              {savedRevision !== null && (
                <div className="tl-thread-clarify-saved" role="status">
                  <p>
                    Saved as revision {savedRevision}. This Action Thread stays unchanged; review and consent to generate a new Action Thread from the updated brain dump.
                  </p>
                  <a className="tl-review-link" href={"#capture/document/" + detail.document_id}>
                    <WorkspaceIcon name="capture" />
                    <span>Open revision {savedRevision} to generate</span>
                    <WorkspaceIcon name="arrow" />
                  </a>
                </div>
              )}
            </form>
          )}
        </div>
      )}
      <ThreadContext graph={graph} />
    </section> : <>
      <div className="tl-thread-view" aria-label="Thread view">
        <button type="button" aria-pressed={shown === "graph"} onClick={() => setView("graph")}><WorkspaceIcon name="branch" /> Graph</button>
        <button type="button" aria-pressed={shown === "list"} onClick={() => setView("list")}><WorkspaceIcon name="tasks" /> List</button>
      </div>
      <div className="tl-thread-columns">
        <div className="tl-thread-route">
          {shown === "graph" ? <ThreadGraph {...graphProps} confirmed={confirmed} narrow={narrow} /> : <ThreadList {...graphProps} />}
        </div>
        {node && <div className="tl-thread-side"><ThreadInspector
          key={node.id + "/" + snapshot.progress.version} graph={graph} node={node}
          state={route.nodeState(node.id)} active={active} pending={locked}
          heading={inspector} onOperation={operate}
        /></div>}
      </div>
    </>}
    <ThreadHistory graph={graph} events={snapshot.events} />
  </article>;
}

export function ActionThreads({ id }: { id: string | null }) {
  return id ? <ThreadWorkspace key={id} id={id} /> : <ThreadIndex />;
}
