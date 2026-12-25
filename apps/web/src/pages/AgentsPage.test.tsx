// NOT-733: the Agents health surface shows cap account/observedAt/provider
// message on capped rows, and every row — capped or not — carries an
// accessible per-agent Re-check capacity button. renderToStaticMarkup pins
// the markup without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import React from "react";
// node --import tsx compiles JSX in classic mode: components reference the
// React global at render time.
(globalThis as { React?: unknown }).React ??= React;

// AgentIcon imports image assets that neither Vite (dev-only) nor tsx
// resolves under node:test — stub them before importing the page.
register("../test-helpers/asset-stub-hooks.mjs", import.meta.url);

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router-dom");
const { default: AgentsPage, recheckNoteFor, canSubmitAgentForm } = await import("./AgentsPage.js");
const { default: AgentConfigFields } = await import("../AgentConfigFields.js");
import type { AgentWithHealth } from "@agent-dealer/shared";

function agentFixture(extra: Partial<AgentWithHealth> = {}): AgentWithHealth {
  return {
    id: "00000000-0000-4000-a000-000000000003",
    name: "Codex Op",
    runtime: "codex_local",
    workspaceRoot: null,
    deckId: null,
    deckName: null,
    playbookId: null,
    defaultPlanModel: null,
    defaultExecuteModel: null,
    defaultPlanBudgetJson: null,
    defaultExecuteBudgetJson: null,
    defaultModel: null,
    defaultEffort: null,
    defaultBudgetJson: null,
    purpose: null,
    playbookIdsJson: null,
    externalMemoryRefsJson: null,
    permissionPolicyJson: null,
    isBuiltin: true,
    createdAt: "2026-09-20T09:00:00.000Z",
    updatedAt: "2026-09-20T10:00:00.000Z",
    healthy: true,
    issues: [],
    ...extra,
  };
}

function render(agents: AgentWithHealth[]): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/agents"] },
      React.createElement(AgentsPage, { agents, agentDeckOnline: true, onRefresh: () => {} })
    )
  );
}

test("capped row shows cap account, observed time, provider message, and the re-check button", () => {
  const html = render([
    agentFixture({
      healthy: false,
      issues: [
        {
          code: "usage_capped",
          message: "Codex capped until 02:30 PM",
          capAccount: "o***@example.com",
          capObservedAt: "2026-11-30T10:00:00.000Z",
          providerMessage: "primary window exhausted",
        },
      ],
    }),
  ]);
  assert.ok(html.includes("Codex capped until 02:30 PM"), "cap message renders");
  assert.ok(html.includes("Cap account: o***@example.com"), "sanitized cap account renders");
  assert.ok(html.includes("Observed:"), "observed time renders");
  assert.ok(html.includes("primary window exhausted"), "provider message renders");
  assert.ok(html.includes(">Re-check capacity<"), "re-check button renders with discernible text");
  assert.ok(
    html.includes('aria-label="Re-check capacity for Codex Op"'),
    "button has an accessible per-agent name"
  );
});

test("unknown cap account renders as unknown", () => {
  const html = render([
    agentFixture({
      healthy: false,
      issues: [{ code: "usage_capped", message: "Codex capped until 02:30 PM", capAccount: null }],
    }),
  ]);
  assert.ok(html.includes("Cap account: unknown"), "null account renders as unknown");
  assert.ok(html.includes(">Re-check capacity<"), "button still renders");
});

test("healthy rows show the re-check button but no cap details", () => {
  const html = render([agentFixture()]);
  assert.ok(html.includes(">Re-check capacity<"), "per-agent button renders on every row");
  assert.ok(
    html.includes('aria-label="Re-check capacity for Codex Op"'),
    "button has an accessible per-agent name"
  );
  assert.ok(!html.includes("Cap account:"), "no cap details without a stored cap");
});

test("every row carries its own re-check button", () => {
  const html = render([
    agentFixture(),
    agentFixture({
      id: "00000000-0000-4000-a000-000000000004",
      name: "Claude Op",
      runtime: "claude_code",
      healthy: false,
      issues: [{ code: "usage_capped", message: "Claude capped until 02:30 PM", capAccount: null }],
    }),
  ]);
  assert.ok(html.includes('aria-label="Re-check capacity for Codex Op"'), "healthy row has a button");
  assert.ok(html.includes('aria-label="Re-check capacity for Claude Op"'), "capped row has a button");
});

// NOT-1442: the agent's deck is read-only text — the stored name, or the UUID
// when box setup sent no name — with the box-setup line and no deck/playbook
// picker.
test("deck renders as read-only text (name or UUID) with the box-setup line and no pickers", () => {
  const deckId = "11111111-1111-4111-8111-111111111111";
  const withName = render([agentFixture({ deckId, deckName: "Deck Seven" })]);
  assert.ok(withName.includes("Deck Seven"), "stored deck name renders on the row");
  const withoutName = render([agentFixture({ deckId, deckName: null })]);
  assert.ok(withoutName.includes(deckId), "UUID renders when there is no deck name");

  const form = renderToStaticMarkup(
    React.createElement(AgentConfigFields, {
      value: {
        runtime: "claude_code",
        deckId,
        deckName: "Deck Seven",
        purpose: "",
        defaultModel: "",
        defaultEffort: "",
        defaultBudget: { maxBudgetUsd: "" },
        allowWorktreeWrite: true,
      },
      onChange: () => {},
    })
  );
  assert.ok(form.includes("Deck Seven"), "form shows the deck name as text");
  assert.ok(form.includes("DEALER_AGENT_DECK"), "form shows the box-setup line");
  assert.ok(!form.includes("Select a deck"), "no deck picker remains");
  assert.doesNotMatch(form, /playbook/i, "no playbook picker");
  assert.doesNotMatch(withoutName, /playbook/i, "no playbook picker on the page");
});

// Repair round 2 (NOT-1442): the read-only deck field can no longer set a
// deck, so create/save must not be gated on deckId — a deck-less agent
// (e.g. a built-in with no deck) stays creatable/editable and health reports
// `deck_missing` until box setup sets the deck.
test("create and save are reachable for a deck-less agent (no deckId gate)", () => {
  assert.equal(canSubmitAgentForm("Claude · Work", false), true, "named form submits with no deck");
  assert.equal(canSubmitAgentForm("  built-in  ", false), true, "edit of a deck-less agent submits");
  assert.equal(canSubmitAgentForm("", false), false, "a name is still required");
  assert.equal(canSubmitAgentForm("Claude · Work", true), false, "busy still blocks");
});

// NOT-733 round 4: an unknown probe claims the stored wait was kept only when
// the refreshed row still carries a cap.
test("unknown re-check note depends on whether the refreshed row still has a cap", () => {
  assert.equal(recheckNoteFor("available", false), "Capacity available — cap cleared.");
  assert.equal(recheckNoteFor("capped", true), "Still capped — updated from the provider.");
  assert.equal(
    recheckNoteFor("unknown", true),
    "Capacity unknown — scheduled another bounded re-check."
  );
  assert.equal(recheckNoteFor("unknown", false), "Capacity unknown — no stored wait.");
});
