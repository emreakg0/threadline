import { useState } from "react";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./sign-in-preview.css";

const branches = [
  {
    condition: "Metrics ready",
    action: "Draft the update",
    next: "Summarize what changed since last week.",
  },
  {
    condition: "Metrics pending",
    action: "Request the numbers",
    next: "Message the metrics owner, then draft the highlights.",
  },
];

export function SignInPreview() {
  const [selected, setSelected] = useState(0);

  return (
    <div className="tl-sign-in-preview">
      <section aria-labelledby="sample-thread-heading">
        <h2 id="sample-thread-heading">
          <WorkspaceIcon name="branch" /> Sample Action Thread
        </h2>
        <h3>Send the weekly team update</h3>
        <p className="tl-sample-note">“Team update due Friday. Use the latest metrics if they’re ready. If we’re still waiting, ask for the numbers and draft the highlights.”</p>

        <div className="tl-sample-graph">
          <p className="tl-sample-decision" id="sample-thread-decision">
            <WorkspaceIcon name="branch" /> Are this week’s metrics ready?
          </p>
          <ul className="tl-sample-branches" aria-labelledby="sample-thread-decision">
            {branches.map(({ condition, action }, index) => (
              <li key={condition}>
                <button
                  type="button"
                  aria-pressed={selected === index}
                  onClick={() => setSelected(index)}
                >
                  <span>{condition}</span>
                  <strong>{action}</strong>
                </button>
              </li>
            ))}
          </ul>
          <p className="tl-sample-next" role="status">
            <WorkspaceIcon name="arrow" />
            <span><strong>Next step</strong> {branches[selected].next}</span>
          </p>
        </div>
      </section>

      <section className="tl-sample-execution" aria-labelledby="sample-execution-heading">
        <h2 id="sample-execution-heading">
          <WorkspaceIcon name="trace" /> How It Works
        </h2>
        <ol className="tl-sample-stages">
          <li><strong>Draft</strong>Turn the brain dump into tasks for each outcome.</li>
          <li><strong>Validate</strong>Check that both paths lead to a next step.</li>
          <li><strong>Save</strong>Keep the draft ready for your review.</li>
        </ol>
        <a className="tl-sample-replay" href="/demo">
          Replay a recorded run <WorkspaceIcon name="arrow" />
        </a>
      </section>
    </div>
  );
}
