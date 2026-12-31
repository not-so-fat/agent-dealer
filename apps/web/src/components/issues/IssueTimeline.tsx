import type { WorkflowEvent } from "@agent-dealer/shared";
import { Link } from "react-router-dom";

function roleNoun(actorType: WorkflowEvent["actorType"]): string {
  if (actorType === "developer") return "Developer";
  if (actorType === "reviewer") return "Reviewer";
  return "Worker";
}

const LABELS: Record<string, (e: WorkflowEvent) => string> = {
  "issue.created": () => "Issue created",
  // NOT-240: pre-execution configuration change (repository and/or agents) with
  // before/after values in the payload — the durable evidence for the edit.
  // NOT-490: a policy-only change names the new auto-merge value.
  "issue.reassigned": (e) => {
    const p = parseJson<{ toAutoMerge?: boolean; toRepo?: string }>(e.payloadJson);
    if (p && typeof p.toAutoMerge === "boolean" && p.toRepo === undefined) {
      return `Auto-merge turned ${p.toAutoMerge ? "on" : "off"}`;
    }
    return "Configuration updated";
  },
  // NOT-363: operator reloaded the task text from the linked Linear ticket.
  "issue.source_reloaded": () => "Task text reloaded from Linear",
  "workflow.started": () => "Workflow started",
  "worker.started": (e) => `${roleNoun(e.actorType)} started${e.round ? ` (round ${e.round})` : ""}`,
  "worker.completed": (e) => `${roleNoun(e.actorType)} finished${e.round ? ` (round ${e.round})` : ""}`,
  "worker.failed": (e) => `${roleNoun(e.actorType)} failed${e.round ? ` (round ${e.round})` : ""}`,
  "worker.deferred": (e) => `${roleNoun(e.actorType)} deferred${e.round ? ` (round ${e.round})` : ""}`,
  "worktree.ready": () => "Worktree ready",
  "worktree.deps_ready": () => "Dependencies ready",
  "worktree.resynced": () => "Worktree resynced to rewritten remote head",
  "deck.connected": () => "Deck connected",
  "brief.resolved": () => "Brief resolved",
  "base.probe": (e) => {
    const result = parseJson<{ result?: string }>(e.payloadJson)?.result;
    return result === "conflict"
      ? "Base conflict found before publish"
      : result === "skipped"
        ? "Base conflict probe skipped"
        : result === "deferred"
          ? "Base conflict probe waiting on base fetch"
          : result === "failed"
            ? "Base conflict probe failed; not published"
            : "Base conflict probe clean";
  },
  "branch.pushed": () => "Branch pushed",
  "checks.started": () => "Checks started",
  "pull_request.opened": () => "Developer opened the PR",
  "pull_request.updated": () => "Developer updated the PR",
  "checks.completed": () => "Checks completed",
  "review.submitted": () => "Reviewer submitted a review",
  "repair.started": (e) => `Repair round ${e.round ?? "?"} started`,
  "guidance.added": () => "Guidance added",
  "task_snapshot.refreshed": () => "Task snapshot refreshed",
  "human_action.requested": () => "Human action requested",
  "human_action.resolved": () => "Human action resolved",
  "final_review.requested": () => "Final review requested",
  "issue.completed": () => "Issue completed",
  "issue.closed": () => "Issue closed",
  // NOT-961: the one automatic operator round after the last allowed review.
  "operator_round.started": (e) =>
    parseJson<{ trigger?: string }>(e.payloadJson)?.trigger === "bare_escalation"
      ? "Operator round started (review limit reached; reviewer escalated without a question)"
      : "Operator round started (review limit reached with changes requested)",
  "operator_round.reported": () => "Operator classified findings and validated",
  "operator_round.follow_ups_filed": (e) => {
    const p = parseJson<{ followUpIds?: string[]; operatorFindings?: unknown[] }>(e.payloadJson);
    const n = p?.followUpIds?.length ?? 0;
    const ops = p?.operatorFindings?.length ?? 0;
    const parts: string[] = [];
    if (n > 0) parts.push(`Operator round filed ${n} linked follow-up${n === 1 ? "" : "s"}`);
    if (ops > 0) parts.push(`${ops} operator finding${ops === 1 ? "" : "s"} recorded on this issue`);
    return parts.length ? parts.join(" · ") : "Operator round: no follow-ups to file";
  },
  "operator_round.held": () => "Operator round held for a human",
  "operator_round.merged": () => "Operator round merged the validated head",
};

const DISPOSITION_LABEL: Record<string, string> = {
  fixed: "fixed",
  follow_up: "follow-up",
  rejected: "not a defect",
};

const DISPOSITION_CLASS: Record<string, string> = {
  fixed: "text-cyber-teal",
  follow_up: "text-amber-300",
  rejected: "text-white/55",
};

type OperatorReportedPayload = {
  findings?: Array<{ fingerprint: string; disposition: string; blocking?: boolean; rationale?: string }>;
  validation?: { commands?: Array<{ command: string; result: string; summary?: string }>; passed?: boolean } | null;
  finalSha?: string | null;
  verifiedHeadSha?: string | null;
  exceptionKind?: string | null;
};

/** NOT-961: operator-round events render their evidence inline — dispositions,
 * validation commands/results and SHA, linked follow-ups, and the hold/merge reason. */
function OperatorRoundBody({ e }: { e: WorkflowEvent }) {
  if (e.type === "operator_round.started") {
    const p = parseJson<{ headSha?: string | null; findings?: unknown[] }>(e.payloadJson);
    const bits: string[] = [];
    if (p?.findings) bits.push(`${p.findings.length} finding(s) carried`);
    if (p?.headSha) bits.push(`at ${p.headSha.slice(0, 8)}`);
    return bits.length ? <span className="text-xs text-white/40">· {bits.join(" · ")}</span> : null;
  }
  if (e.type === "operator_round.reported") {
    const p = parseJson<OperatorReportedPayload>(e.payloadJson);
    if (!p) return null;
    const commands = p.validation?.commands ?? [];
    return (
      <div className="text-xs text-white/60 space-y-0.5" data-testid="operator-round-report">
        {p.exceptionKind ? (
          <div className="text-red-300">Stopped before edits: {p.exceptionKind.replace(/_/g, " ")}</div>
        ) : null}
        {(p.findings ?? []).map((f) => (
          <div key={f.fingerprint}>
            <span className={DISPOSITION_CLASS[f.disposition] ?? "text-white/70"}>
              {DISPOSITION_LABEL[f.disposition] ?? f.disposition}
            </span>{" "}
            <span className="text-white/70">{f.fingerprint}</span>
            {f.blocking ? <span className="text-white/40"> (blocking)</span> : null}
            {f.rationale ? <span className="text-white/45"> — {f.rationale}</span> : null}
          </div>
        ))}
        {p.validation ? (
          <div>
            <span className={p.validation.passed ? "text-cyber-teal" : "text-red-300"}>
              Validation {p.validation.passed ? "passed" : "failed"}
            </span>
            {commands.map((c) => (
              <span key={c.command} className="text-white/45">
                {" "}· <code>{c.command}</code> {c.result}
                {c.summary ? ` (${c.summary})` : ""}
              </span>
            ))}
            {p.finalSha ? <span className="text-white/45"> · final {p.finalSha.slice(0, 8)}</span> : null}
          </div>
        ) : null}
      </div>
    );
  }
  if (e.type === "operator_round.follow_ups_filed") {
    // NOT-1757: an operator-only finding carries its redacted proposal
    // (description + acceptance criteria) and evidence on this handoff —
    // render all of it, not only the key/title, or the operator sees a
    // finding exists but has nothing actionable to act on.
    const p = parseJson<{
      followUpIds?: string[];
      operatorFindings?: Array<{
        findingKey?: string;
        title?: string;
        description?: string;
        acceptanceCriteria?: string;
        evidence?: string;
      }>;
    }>(e.payloadJson);
    const ids = p?.followUpIds ?? [];
    const ops = p?.operatorFindings ?? [];
    if (ids.length === 0 && ops.length === 0) return null;
    return (
      <div className="text-xs space-y-1">
        {ids.length > 0 ? (
          <div>
            {ids.map((id, i) => (
              <span key={id}>
                {i > 0 ? " · " : "· "}
                <Link to={`/issues/${id}`} className="text-cyber-teal hover:underline">
                  {id.slice(0, 8)}
                </Link>
              </span>
            ))}
          </div>
        ) : null}
        {ops.map((f, i) => (
          <div key={f.findingKey ?? i} data-testid="operator-finding" className="text-white/60 space-y-0.5">
            <div>
              {ids.length === 0 && i === 0 ? "· " : null}
              operator finding <span className="text-amber-300">{f.findingKey}</span>
              {f.title ? ` — ${f.title}` : ""}
            </div>
            {f.description ? (
              <div className="text-white/55">
                <span className="text-white/40">Proposal: </span>
                {f.description}
              </div>
            ) : null}
            {f.acceptanceCriteria ? (
              <div className="text-white/55 whitespace-pre-wrap">
                <span className="text-white/40">Acceptance criteria: </span>
                {f.acceptanceCriteria}
              </div>
            ) : null}
            {f.evidence ? (
              <div className="text-white/55">
                <span className="text-white/40">Evidence: </span>
                {f.evidence}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    );
  }
  if (e.type === "operator_round.held") {
    const p = parseJson<{ reason?: string; question?: string }>(e.payloadJson);
    if (!p?.reason) return null;
    return (
      <span className="text-xs text-red-300">
        · {p.reason}
        {p.question ? <span className="text-white/60"> Question: {p.question}</span> : null}
      </span>
    );
  }
  if (e.type === "operator_round.merged") {
    const p = parseJson<{ prNumber?: number | null; headSha?: string | null }>(e.payloadJson);
    const bits: string[] = [];
    if (p?.prNumber) bits.push(`PR #${p.prNumber}`);
    if (p?.headSha) bits.push(p.headSha.slice(0, 8));
    return bits.length ? <span className="text-xs text-cyber-teal">· {bits.join(" · ")}</span> : null;
  }
  return null;
}

function parseJson<T>(json: string | null): T | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

const VERDICT_CLASS: Record<string, string> = {
  approved: "text-cyber-teal",
  changes_requested: "text-amber-300",
  escalated: "text-red-300",
};

/** PR open/update and a submitted review are handoffs between agents, not chat — the
 * ticket calls for rendering them as linked artifacts rather than a plain text line. */
function EventBody({ e }: { e: WorkflowEvent }) {
  if (e.type.startsWith("operator_round.")) return <OperatorRoundBody e={e} />;
  if (e.type === "pull_request.opened" || e.type === "pull_request.updated") {
    const payload = parseJson<{ prNumber?: number; branch?: string }>(e.payloadJson);
    if (e.artifactRef) {
      return (
        <a href={e.artifactRef} target="_blank" rel="noreferrer" className="text-sm text-cyber-teal hover:underline">
          PR {payload?.prNumber ? `#${payload.prNumber}` : ""} {payload?.branch ? `(${payload.branch})` : ""}
        </a>
      );
    }
    return null;
  }
  if (e.type === "review.submitted") {
    const result = parseJson<{ verdict: string; findings?: Array<{ severity: string }> }>(e.payloadJson);
    if (!result) return null;
    return (
      <span className="text-sm">
        <span className={VERDICT_CLASS[result.verdict] ?? "text-white/70"}>{result.verdict.replace("_", " ")}</span>
        {result.findings?.length ? ` · ${result.findings.length} finding(s)` : ""}
      </span>
    );
  }
  if (e.type === "guidance.added") {
    const payload = parseJson<{ markdown?: string }>(e.payloadJson);
    return payload?.markdown ? <span className="text-sm text-white/55 italic">— {payload.markdown}</span> : null;
  }
  if (
    e.type === "worker.started" ||
    e.type === "worker.completed" ||
    e.type === "worker.failed" ||
    e.type === "worker.deferred" ||
    e.type === "worktree.ready" ||
    e.type === "deck.connected" ||
    e.type === "brief.resolved" ||
    e.type === "branch.pushed" ||
    e.type === "checks.started" ||
    e.type === "checks.completed"
  ) {
    const payload = parseJson<{
      runtime?: string | null;
      model?: string | null;
      sessionId?: string;
      worktreePath?: string | null;
      resolution?: string;
      snapshot?: string;
      commitsAhead?: number;
      branch?: string;
      reason?: string;
      until?: string;
    }>(e.payloadJson);
    if (!payload) return null;
    const bits: string[] = [];
    if (payload.runtime) bits.push(payload.runtime);
    if (payload.model) bits.push(payload.model);
    if (payload.sessionId) bits.push(payload.sessionId.slice(0, 8));
    if (payload.worktreePath) bits.push(payload.worktreePath);
    if (payload.resolution) bits.push(payload.resolution);
    if (payload.branch) bits.push(payload.branch);
    if (payload.commitsAhead != null) bits.push(`${payload.commitsAhead} ahead`);
    if (payload.snapshot) bits.push(payload.snapshot);
    if (e.type === "worker.deferred" || e.type === "worker.failed") {
      if (payload.reason) bits.push(payload.reason);
      if (e.type === "worker.deferred" && payload.until) {
        bits.push(`until ${new Date(payload.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
      }
    }
    if (bits.length === 0) return null;
    return <span className="text-xs text-white/40">· {bits.join(" · ")}</span>;
  }
  return null;
}

function describe(e: WorkflowEvent): string {
  return LABELS[e.type]?.(e) ?? e.type;
}

const ACTOR_LABEL: Record<WorkflowEvent["actorType"], string> = {
  human: "You",
  system: "System",
  developer: "Developer",
  reviewer: "Reviewer",
};

const ACTOR_CLASS: Record<WorkflowEvent["actorType"], string> = {
  human: "bg-cyber-teal/15 text-cyber-teal",
  system: "bg-white/10 text-white/50",
  developer: "bg-cyber-violet/20 text-cyber-violet-light",
  reviewer: "bg-[#C4B643]/25 text-[#E8DC7A]",
};

/** Who acted: role badge, plus the agent/session ref when the coordinator recorded one. */
function actorText(e: WorkflowEvent): string {
  return e.actorRef ? `${ACTOR_LABEL[e.actorType]} · ${e.actorRef}` : ACTOR_LABEL[e.actorType];
}

export default function IssueTimeline({ events }: { events: WorkflowEvent[] }) {
  if (events.length === 0) return <p className="text-white/40 text-sm">No activity yet.</p>;
  return (
    <div className="space-y-1">
      {events.map((e) => {
        // EventBody is hook-free, so calling it directly tells us whether there is
        // evidence to lay out (an empty full-width line would add a stray gap).
        const body = EventBody({ e });
        // NOT-961: below `sm` the row wraps — time and actor stay on the metadata
        // line while the label and the evidence each take a full line beneath it,
        // instead of being squeezed into a sliver beside the actor badge. From
        // `sm` up the original single-row layout is unchanged.
        return (
          <div
            key={e.id}
            data-testid="timeline-row"
            className="flex flex-wrap sm:flex-nowrap items-baseline gap-x-3 gap-y-1 py-1.5 border-b border-white/5 last:border-0"
          >
            <span className="text-xs text-white/35 w-20 shrink-0 tabular-nums">{new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <span className={`text-[11px] leading-none px-1.5 py-0.5 rounded shrink-0 ${ACTOR_CLASS[e.actorType]}`}>{actorText(e)}</span>
            <span data-testid="timeline-label" className="basis-full sm:basis-auto text-sm text-white/80 min-w-0 break-words [overflow-wrap:anywhere]">{describe(e)}</span>
            {body ? (
              <div data-testid="timeline-body" className="basis-full sm:basis-auto min-w-0 break-words [overflow-wrap:anywhere]">
                {body}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
