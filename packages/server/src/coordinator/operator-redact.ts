// packages/server/src/coordinator/operator-redact.ts
//
// NOT-961: redaction for operator-round text. Everything an operator session writes
// (finding rationales, validation commands/summaries, exception questions, proposals)
// is redacted before it is emitted on the timeline, persisted on the round, served by
// the issue API or used to file a follow-up. Dependency-free so the repository layer
// can enforce it on every write.
import type { OperatorRoundReport } from "@agent-dealer/shared";

/**
 * Never surface secret-looking values in a question, reason or follow-up. The prompt
 * forbids including them; this is defense in depth for the persisted/visible text.
 */
export function redactSensitive(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]|github_pat|sk|sk-ant|lin_api|xox[abprs]|AKIA)[-_A-Za-z0-9]{8,}\b/g, "[REDACTED]")
    .replace(
      /\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|database_url)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      "$1[REDACTED]"
    )
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, (m) => (/^[0-9a-f]{40}$/i.test(m) ? m : "[REDACTED]"))
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi, (m) => m.replace(/:[^:@/]+@$/, ":[REDACTED]@"));
}

export function redactProposal<T extends { title: string; description: string; acceptanceCriteria: string }>(p: T): T {
  return {
    ...p,
    title: redactSensitive(p.title),
    description: redactSensitive(p.description),
    acceptanceCriteria: redactSensitive(p.acceptanceCriteria),
  };
}

/**
 * Redacts every free-text field of an operator report. Applied before the report is
 * emitted on the timeline, persisted on the round or served by the issue API — the
 * session's raw text never leaves the coordinator unredacted.
 */
export function redactOperatorReport(report: OperatorRoundReport): OperatorRoundReport {
  return {
    ...report,
    findings: report.findings.map((f) => ({
      ...f,
      fingerprint: redactSensitive(f.fingerprint),
      rationale: redactSensitive(f.rationale),
      ...(f.followUp ? { followUp: redactProposal(f.followUp) } : {}),
    })),
    ...(report.validation
      ? {
          validation: {
            ...report.validation,
            commands: report.validation.commands.map((c) => ({
              ...c,
              command: redactSensitive(c.command),
              ...(c.summary !== undefined ? { summary: redactSensitive(c.summary) } : {}),
            })),
          },
        }
      : {}),
    ...(report.finalSha !== undefined ? { finalSha: redactSensitive(report.finalSha) } : {}),
    ...(report.exception
      ? {
          exception: {
            ...report.exception,
            question: redactSensitive(report.exception.question),
            ...(report.exception.replacement ? { replacement: redactProposal(report.exception.replacement) } : {}),
          },
        }
      : {}),
  };
}
