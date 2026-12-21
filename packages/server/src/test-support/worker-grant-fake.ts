// packages/server/src/test-support/worker-grant-fake.ts
//
// NOT-1338: in-memory fake Deck grant authority for tests — the test Deck
// issues contract-shaped Runner grants (NOT-1336 shape: `ag_` id, `adg_`-
// prefixed bearer bound to that id, grantKind runner, single-deck
// allowedDecks, five-minute expiry from the injected clock); Dealer code
// under test still validates every payload fail-closed and consumes/revokes
// through the same `WorkerDeckGrantIssuer` interface production uses. No
// HTTP, no DB, no bearer persistence. `failRevoke` simulates an authority
// outage: cleanup resolves durable-pending (the fake's pending set stands in
// for the NOT-1337 store) so callers' pending surfacing is assertable.
import { randomUUID } from "node:crypto";
import {
  DECK_JOB_GRANT_MAX_TTL_MS,
  DeckJobGrantError,
  validateDeckJobGrant,
  type DeckJobGrant,
} from "../adapters/agent-deck-grant.js";
import {
  assertScopedDeckGrantUsable,
  DECK_WORKER_GRANT_LABEL,
  DECK_WORKER_GRANT_SUBMITTER,
  ScopedDeckGrant,
  type RunnerDeckGrantPayload,
  type WorkerDeckGrantExpected,
  type WorkerDeckGrantIssuer,
  type WorkerDeckGrantScope,
} from "../runners/scoped-grant.js";
import type { DeckJobGrantCleanupResult } from "../adapters/agent-deck-grant.js";

export interface FakeWorkerDeckGrantIssuer extends WorkerDeckGrantIssuer {
  /** Grant ids issued locally through this fake, in order. */
  readonly issuedIds: string[];
  /** Grant ids whose cleanup began (pending or revoked), in order. */
  readonly cleanupIds: string[];
  /** Grant ids still awaiting authority acknowledgement (`failRevoke`). */
  readonly pendingIds: string[];
  /** The exact wire payloads issued, for Runner-adoption assertions. */
  readonly payloads: Array<{ grant: Record<string, unknown>; token: string }>;
}

export function createFakeWorkerDeckGrantIssuer(opts: {
  failRevoke?: boolean;
  /**
   * Simulate a revocation-store failure: `revoke()` throws
   * `deck_job_grant_storage_error` before anything is persisted — no
   * pending row, no cleanup record, grant state unchanged (mirrors the
   * production issuer's first-write failure).
   */
  failRevokeStorage?: boolean;
  nowMs?: number;
} = {}): FakeWorkerDeckGrantIssuer {
  const states = new Map<string, "active" | "consumed" | "revoked">();
  const runtimes = new Map<string, string>();
  const issuedIds: string[] = [];
  const cleanupIds: string[] = [];
  const pendingIds: string[] = [];
  const payloads: Array<{ grant: Record<string, unknown>; token: string }> = [];
  const now = () => opts.nowMs ?? Date.now();

  const mint = (scope: WorkerDeckGrantScope): { grant: Record<string, unknown>; token: string; parsed: DeckJobGrant } => {
    const id = `ag_${randomUUID()}`;
    const record: Record<string, unknown> = {
      id,
      grantKind: "runner",
      allowedDecks: [scope.deckId],
      label: DECK_WORKER_GRANT_LABEL,
      defaultDeck: scope.deckId,
      runId: scope.sessionId,
      workspaceRoot: scope.workspaceRoot,
      profile: scope.profile,
      submitter: DECK_WORKER_GRANT_SUBMITTER,
      sessionId: scope.sessionId,
      expiresAt: new Date(now() + DECK_JOB_GRANT_MAX_TTL_MS).toISOString(),
    };
    const token = `adg_${id}_${randomUUID().replace(/-/g, "")}`;
    const parsed = validateDeckJobGrant({ grant: record, token }, {
      label: DECK_WORKER_GRANT_LABEL,
      defaultDeck: scope.deckId,
      runId: scope.sessionId,
      workspaceRoot: scope.workspaceRoot,
      profile: scope.profile,
      submitter: DECK_WORKER_GRANT_SUBMITTER,
      sessionId: scope.sessionId,
    }, now());
    return { grant: record, token, parsed };
  };

  const issuer: FakeWorkerDeckGrantIssuer = {
    issuedIds,
    cleanupIds,
    pendingIds,
    payloads,
    async issueLocal(scope) {
      const { grant, token, parsed } = mint(scope);
      issuedIds.push(parsed.id);
      payloads.push({ grant, token });
      states.set(parsed.id, "active");
      runtimes.set(parsed.id, scope.runtime);
      return new ScopedDeckGrant(parsed, issuer);
    },
    adopt(payload: RunnerDeckGrantPayload, scope) {
      const parsed = validateDeckJobGrant(payload, {
        label: DECK_WORKER_GRANT_LABEL,
        defaultDeck: scope.deckId,
        runId: scope.sessionId,
        workspaceRoot: scope.workspaceRoot,
        profile: scope.profile,
        submitter: DECK_WORKER_GRANT_SUBMITTER,
        sessionId: scope.sessionId,
      }, now());
      runtimes.set(parsed.id, scope.runtime);
      if (!states.has(parsed.id)) states.set(parsed.id, "active");
      return new ScopedDeckGrant(parsed, issuer);
    },
    async revoke(grant): Promise<DeckJobGrantCleanupResult> {
      if (opts.failRevokeStorage) {
        throw new DeckJobGrantError(
          "deck_job_grant_storage_error",
          "deck_job_grant_storage_error: deck job grant revocation state could not be persisted or read (storage failure)",
        );
      }
      if (!cleanupIds.includes(grant.id)) cleanupIds.push(grant.id);
      states.set(grant.id, "revoked");
      if (opts.failRevoke) {
        if (!pendingIds.includes(grant.id)) pendingIds.push(grant.id);
        return {
          status: "pending",
          grantId: grant.id,
          attempts: 1,
          nextRetryAtMs: now() + 30_000,
          failureKind: "authority",
        };
      }
      return { status: "revoked", grantId: grant.id, attempts: 0 };
    },
    stateFor: (grantId) => states.get(grantId) ?? "active",
    assertUsable(grant, expected: WorkerDeckGrantExpected, nowMs: number) {
      assertScopedDeckGrantUsable({
        grant: grant.grant,
        state: states.get(grant.id) ?? "active",
        recordedRuntime: runtimes.get(grant.id),
        expected,
        nowMs,
        assertLocallyUsable: () => {},
      });
    },
    consume(grant) {
      if ((states.get(grant.id) ?? "active") === "active") states.set(grant.id, "consumed");
    },
  };
  return issuer;
}
