// NOT-961: tests that exercise the `attempts_exhausted` park (and what an operator does
// with it) mark the issue's one automatic operator round as already spent first —
// otherwise the last review routes to that round instead of parking.
import { createOperatorRound, updateOperatorRound } from "../repository/operator-rounds.js";
import { randomUUID } from "node:crypto";

export function spendOperatorRoundForTests(issueId: string): void {
  createOperatorRound({
    issueId,
    workflowInstanceId: randomUUID(),
    trigger: "changes_requested",
    findings: [],
    startHeadSha: null,
  });
  updateOperatorRound(issueId, { outcome: "needs_human", holdReason: "spent (test fixture)" });
}
