import { z } from "zod";
import type { WorkflowInstance } from "./workflow.js";

export const QueueEntryState = z.enum(["queued", "admitted", "removed"]);
export type QueueEntryState = z.infer<typeof QueueEntryState>;

export const QueueEntry = z.object({
  id: z.string().uuid(),
  issueId: z.string().uuid(),
  position: z.number().int(),
  enqueuedAt: z.string(),
  state: QueueEntryState,
  waitReason: z.string().nullable(),
  waitReasonAt: z.string().nullable(),
});
export type QueueEntry = z.infer<typeof QueueEntry>;

/** Enriched row for GET /api/queue — includes issue title for UI/CLI. */
export const QueueEntryView = QueueEntry.extend({
  title: z.string().optional(),
  issueStatus: z.string().optional(),
});
export type QueueEntryView = z.infer<typeof QueueEntryView>;

export const EnqueueIssueInput = z.object({
  issueId: z.string().uuid(),
});
export type EnqueueIssueInput = z.infer<typeof EnqueueIssueInput>;

/**
 * NOT-112: relative reorder only — no arbitrary integer positions. Server computes ranks.
 * `before` / `after` name another queued issue; a concurrent admission of that reference
 * yields 409 rather than a corrupted order.
 */
export const QueueMoveTarget = z.union([
  z.literal("top"),
  z.literal("bottom"),
  z.object({ before: z.string().uuid() }).strict(),
  z.object({ after: z.string().uuid() }).strict(),
]);
export type QueueMoveTarget = z.infer<typeof QueueMoveTarget>;

export const MoveQueueEntryInput = z.object({
  to: QueueMoveTarget,
});
export type MoveQueueEntryInput = z.infer<typeof MoveQueueEntryInput>;

/**
 * NOT-215: operator-chosen active-issue admission limit (the owner's WIP bound).
 * NOT-1305 replaces the former five-issue hard ceiling: the setting itself is
 * any positive integer, and live Runner capacity clamps how many incremental
 * starts a tick may actually make (see coordinator admission). There is no
 * fixed numeric ceiling — unavailable capacity admits zero, never "unlimited".
 */
export const DEFAULT_MAX_ACTIVE_ISSUES = 1;

export const AdmissionSettingsInput = z.object({
  maxActiveIssues: z.number().int().min(1),
});
export type AdmissionSettingsInput = z.infer<typeof AdmissionSettingsInput>;

/** Read model for the Admission queue header: truthful active/waiting/limit counts. */
export const AdmissionStatus = z.object({
  active: z.number().int().min(0),
  waiting: z.number().int().min(0),
  /** Effective admission limit (owner WIP setting clamped to live Runner capacity). */
  limit: z.number().int().min(0),
  /** Persisted operator setting (may exceed `limit` when live capacity is tighter). */
  maxActiveIssues: z.number().int().min(1),
  /** Live capacity ceiling: occupying issues plus whole attempts the free Dealer weight affords. */
  ceiling: z.number().int().min(0),
  /** Values the UI may offer — never above the live ceiling. */
  options: z.array(z.number().int().min(1)),
  /** True when occupancy exceeds the limit (e.g. a human resume over capacity). */
  overCap: z.boolean(),
});
export type AdmissionStatus = z.infer<typeof AdmissionStatus>;

/**
 * NOT-118 `POST /api/issues/:id/start` response. Start has no queue bypass: it moves the
 * issue to the front and admits it when a slot is free, otherwise it waits at the top with
 * a reason. `workItem` is the round-1 developer item the admitted start enqueued.
 */
export type StartIssueResponse =
  | {
      state: "admitted";
      instance: WorkflowInstance;
      workItem: { id: string; kind: string };
    }
  | { state: "queued"; position: number; waitReason: string | null };

/**
 * NOT-217 `POST /api/issues/:id/execute` response. Execute now bypasses queue order
 * only: it admits immediately when eligible with free capacity, and otherwise refuses
 * with the reason — never enqueuing, moving, or reordering. `queued`/`position` report
 * the untouched queue state so the caller can show where the issue still waits.
 */
export type ExecuteIssueResponse =
  | {
      state: "admitted";
      instance: WorkflowInstance;
      workItem: { id: string; kind: string };
    }
  | {
      state: "refused";
      reason: string;
      queued: boolean;
      position: number | null;
      waitReason: string | null;
    };
