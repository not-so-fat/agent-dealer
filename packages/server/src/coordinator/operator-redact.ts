// packages/server/src/coordinator/operator-redact.ts
//
// NOT-961: redaction for operator-round text. Everything an operator session writes
// (finding rationales, validation commands/summaries, exception questions, proposals)
// is redacted before it is emitted on the timeline, persisted on the round, served by
// the issue API or used to file a follow-up. Dependency-free so the repository layer
// can enforce it on every write.
import type { OperatorRoundReport } from "@agent-dealer/shared";

/**
 * A reviewer finding fingerprint is a kebab-case slug of words ("missing-exact-head-
 * connector-visual-evidence"). Long slugs are not secret-looking tokens: redacting them
 * turned every carried fingerprint of 40+ chars into "[REDACTED]", so operator-round
 * reports could never match the carried findings (2026-12-15: NOT-1056, NOT-1062 held as
 * duplicated/unknown fingerprints). A slug here is 3+ lowercase segments, each a word
 * with at most two digits — random/hex/base64 tokens do not have that shape.
 */
function isWordSlug(m: string): boolean {
  const parts = m.split("-");
  return parts.length >= 3 && parts.every((p) => /^[a-z]{0,20}[0-9]{0,2}[a-z]{0,20}$/.test(p) && p.length > 0 && p.length <= 24);
}

/**
 * Never surface secret-looking values in a question, reason or follow-up. The prompt
 * forbids including them; this is defense in depth for the persisted/visible text.
 */
export function redactSensitive(text: string): string {
  // Vendor prefixes require their real separator (ghp_, sk-, xoxb-, …) so a slug
  // segment starting with a prefix-like word ("skips-policy", "ghost-…") survives.
  return text
    .replace(/\b(?:(?:gh[pousr]_|github_pat_|sk-|lin_api_|xox[abprs]-)[-_A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(
      /\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|database_url)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      "$1[REDACTED]"
    )
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, (m) => (/^[0-9a-f]{40}$/i.test(m) || isWordSlug(m) ? m : "[REDACTED]"))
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
              // NOT-1700: setup metadata is operator free text like the rest of
              // the entry — redact it too so no payload value leaves unredacted.
              ...(c.setup !== undefined
                ? {
                    setup: {
                      ...(c.setup.baseSha !== undefined
                        ? { baseSha: redactSensitive(c.setup.baseSha) }
                        : {}),
                      revertedPaths: (c.setup.revertedPaths ?? []).map((p) => redactSensitive(p)),
                      ...(c.setup.description !== undefined
                        ? { description: redactSensitive(c.setup.description) }
                        : {}),
                    },
                  }
                : {}),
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
