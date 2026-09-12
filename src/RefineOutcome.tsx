import type { RefinementStatus } from "@shared/contracts";

const stages = {
  capture: "Finding the input field",
  read: "Reading the input field",
  model: "Requesting refinement",
  apply: "Applying refined text",
};
const outcomes = {
  running: "Refining",
  succeeded: "Refinement applied",
  unchanged: "No changes from the model",
  empty: "No text to refine",
  failed: "Refinement failed",
  "timed-out": "Refinement timed out",
  cancelled: "Refinement cancelled",
};

export function RefineOutcome({ status }: { status: RefinementStatus | null }) {
  if (!status) return null;
  return <div className="refine-outcome" role="status">
    <strong>{outcomes[status.outcome]}</strong>
    <p>{status.message ?? stages[status.stage]}</p>
    <small>{stages[status.stage]} · {status.model} · {status.reasoningEffort}</small>
  </div>;
}
