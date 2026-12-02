import { useState } from "react";
import { WorkspaceIcon } from "./WorkspaceIcon";
import "./sign-in-preview.css";

const branches = [
  {
    condition: "Dry weather",
    action: "Go for a hike",
    next: "Check trail conditions and pick a route.",
  },
  {
    condition: "Rain",
    action: "Visit the museum",
    next: "Check museum hours and book tickets.",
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
        <h3>Plan Saturday with friends</h3>
        <p className="tl-sample-note">“Let’s go hiking on Saturday. If it rains, let’s visit the museum.”</p>

        <div className="tl-sample-graph">
          <p className="tl-sample-decision" id="sample-thread-decision">
            <WorkspaceIcon name="branch" /> Will it rain on Saturday?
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
          <li><strong>Draft</strong>Turn the note into a decision with two paths.</li>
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
