// packages/server/src/test-support/deck-grant-channel.ts
//
// NOT-1338: shared fake-Deck grant channel for tests that inject a
// `deckCallTool` double into the deck preflight. The channel issuer
// (`createChannelWorkerDeckGrantIssuer`) issues/revokes over the injected
// channel with the same Runner contract payloads production Deck returns
// over REST — `request_deck_grant` mints a contract-shaped grant echoing the
// requested scope, `revoke_deck_grant` acknowledges by id. Every other tool
// falls through to the test's own double unchanged.
import { randomUUID } from "node:crypto";

function textResult(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/** Grant-channel answer for `name`, or null when `name` is not a grant tool. */
export function deckGrantChannelResult(
  name: string,
  args: Record<string, unknown>,
): { content: Array<{ type: "text"; text: string }> } | null {
  if (name === "revoke_deck_grant") {
    return textResult({ success: true, data: { id: args.id, revoked: true } });
  }
  if (name !== "request_deck_grant") return null;
  const id = `ag_${randomUUID()}`;
  const token = `adg_${id}_${randomUUID().replace(/-/g, "")}`;
  const grant = {
    id,
    grantKind: "runner",
    allowedDecks: [args.defaultDeck],
    label: args.label,
    defaultDeck: args.defaultDeck,
    runId: args.runId,
    workspaceRoot: args.workspaceRoot,
    profile: args.profile,
    submitter: args.submitter,
    sessionId: args.sessionId ?? null,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  return textResult({ success: true, data: { grant, token } });
}

/** Wrap a deck double so grant tools are answered and the rest pass through. */
export function withDeckGrantChannel<T extends (name: string, args: Record<string, unknown>) => Promise<unknown>>(
  inner: T,
): T {
  return (async (name: string, args: Record<string, unknown>) => {
    const grant = deckGrantChannelResult(name, args);
    return grant ?? inner(name, args);
  }) as T;
}
