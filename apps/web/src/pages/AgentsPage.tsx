import { useState } from "react";
import type { AgentWithHealth, CreateAgentInput, UpdateAgentInput } from "@agent-dealer/shared";
import { resolveProfileBudgetJson, resolveProfileModel } from "@agent-dealer/shared";
import AgentConfigFields, {
  permissionFlagsFromJson,
  permissionOverride,
  type AgentConfigValue,
} from "../AgentConfigFields";
import { createAgent, deleteAgent, recheckAgentCapacity, updateAgent } from "../api";
import { runtimeLabel } from "../lib/display";
import { agentPhaseBudgetFromJson, budgetFormEmpty, phaseBudgetFromForm } from "../lib/budgetForm";
import Badge from "../components/ui/Badge";
import AgentConnectionsBar from "../components/agents/AgentConnectionsBar";
import RuntimeCapacityStrip from "../components/agents/RuntimeCapacityStrip";
import HostPowerStatus from "../components/agents/HostPowerStatus";
import { AgentRuntimeIcon } from "../components/agents/AgentIcon";

type Props = {
  agents: AgentWithHealth[];
  agentDeckOnline: boolean;
  onRefresh: () => void;
  /** NOT-733: apply the re-checked row immediately (the full refresh follows). */
  onAgentUpdated?: (agent: AgentWithHealth) => void;
};

const emptyConfig = (): AgentConfigValue => ({
  runtime: "claude_code",
  deckId: "",
  deckName: "",
  purpose: "",
  defaultModel: "",
  defaultEffort: "",
  defaultBudget: budgetFormEmpty(),
  allowWorktreeWrite: true,
});

/**
 * NOT-733 round 4: the re-check note for one probe verdict. Unknown keeps the
 * stored wait only when the refreshed row still carries a cap — a healthy
 * agent (or an old-account cap just invalidated) has no wait to keep, and
 * must not claim one was kept.
 */
export function recheckNoteFor(
  status: "available" | "capped" | "unknown",
  stillBlocked: boolean
): string {
  if (status === "available") return "Capacity available — cap cleared.";
  if (status === "capped") return "Still capped — updated from the provider.";
  return stillBlocked
    ? "Capacity unknown — scheduled another bounded re-check."
    : "Capacity unknown — no stored wait.";
}

function agentCapacityBlocked(agent: AgentWithHealth): boolean {
  return agent.issues.some((i) => i.code === "usage_capped" || i.code === "capacity_recheck");
}

/**
 * Repair round 2 (NOT-1442): create/save are gated on name (and busy) only —
 * deliberately NOT on deckId. The deck field is read-only (set by box setup),
 * so gating on it made "Create agent" unreachable and left deck-less agents
 * (e.g. built-ins) un-editable. A deck-less save succeeds and health reports
 * `deck_missing` until box setup sets the deck.
 */
export function canSubmitAgentForm(name: string, busy: boolean): boolean {
  return !busy && !!name.trim();
}

export default function AgentsPage({ agents, agentDeckOnline, onRefresh, onAgentUpdated }: Props) {
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [config, setConfig] = useState<AgentConfigValue>(emptyConfig());
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editConfig, setEditConfig] = useState<AgentConfigValue>(emptyConfig());
  const [rechecking, setRechecking] = useState<Record<string, boolean>>({});
  const [recheckNote, setRecheckNote] = useState<Record<string, string>>({});

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmitAgentForm(name, busy)) return;
    setBusy(true);
    try {
      const body: CreateAgentInput = {
        name: name.trim(),
        runtime: config.runtime,
        deckId: config.deckId || null,
        deckName: config.deckId ? config.deckName.trim() || null : null,
        defaultModel: config.defaultModel.trim() || null,
        defaultEffort: config.defaultEffort || null,
        defaultBudget: phaseBudgetFromForm(config.defaultBudget),
        purpose: config.purpose.trim() || null,
        permissionPolicy: permissionOverride(config),
      };
      await createAgent(body);
      setName("");
      setConfig(emptyConfig());
      setShowForm(false);
      onRefresh();
    } catch (err) {
      alert(String(err));
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (agent: AgentWithHealth) => {
    setEditingId(agent.id);
    setEditName(agent.name);
    setEditConfig({
      runtime: agent.runtime,
      deckId: agent.deckId ?? "",
      deckName: agent.deckName ?? "",
      purpose: agent.purpose ?? "",
      // Effective values, not just the role-neutral columns: a profile written before
      // NOT-71 keeps its defaults in the legacy plan/execute columns, and showing blank
      // here would hide the values the session actually runs with (and silently discard
      // them on save).
      defaultModel: resolveProfileModel(agent) ?? "",
      defaultEffort: agent.defaultEffort ?? "",
      defaultBudget: agentPhaseBudgetFromJson(resolveProfileBudgetJson(agent)),
      ...permissionFlagsFromJson(agent.permissionPolicyJson),
    });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditConfig(emptyConfig());
  };

  const saveEdit = async (agent: AgentWithHealth) => {
    if (!canSubmitAgentForm(editName, busy)) return;
    setBusy(true);
    try {
      const body: UpdateAgentInput = {
        name: editName.trim(),
        runtime: editConfig.runtime,
        deckId: editConfig.deckId || null,
        deckName: editConfig.deckId ? editConfig.deckName.trim() || null : null,
        defaultModel: editConfig.defaultModel.trim() || null,
        defaultEffort: editConfig.defaultEffort || null,
        defaultBudget: phaseBudgetFromForm(editConfig.defaultBudget),
        purpose: editConfig.purpose.trim() || null,
        permissionPolicy: permissionOverride(editConfig),
      };
      await updateAgent(agent.id, body);
      cancelEdit();
      onRefresh();
    } catch (err) {
      alert(String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (agent: AgentWithHealth) => {
    if (!confirm(`Delete agent "${agent.name}"?`)) return;
    setBusy(true);
    try {
      await deleteAgent(agent.id);
      onRefresh();
    } catch (err) {
      alert(String(err));
    } finally {
      setBusy(false);
    }
  };

  // NOT-733: force a fresh live probe for one agent's runtime (account switch,
  // early reset) and refresh the row from the result.
  const recheck = async (agent: AgentWithHealth) => {
    setRechecking((m) => ({ ...m, [agent.id]: true }));
    setRecheckNote((m) => ({ ...m, [agent.id]: "" }));
    try {
      const result = await recheckAgentCapacity(agent.id);
      onAgentUpdated?.(result.agent);
      onRefresh();
      setRecheckNote((m) => ({
        ...m,
        [agent.id]: recheckNoteFor(result.probe.status, agentCapacityBlocked(result.agent)),
      }));
    } catch (err) {
      setRecheckNote((m) => ({ ...m, [agent.id]: `Re-check failed: ${String(err)}` }));
    } finally {
      setRechecking((m) => ({ ...m, [agent.id]: false }));
    }
  };

  const issueCount = agents.filter((a) => !a.healthy).length;

  return (
    <div className="flex-1 overflow-y-auto px-6 py-4 max-w-6xl mx-auto w-full">
      <div className="mb-6 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
        <div className="min-w-0">
          <h1 className="heading-page">Agents</h1>
          <p className="text-sm text-white/50 mt-1">
            Saved execution profiles — pick one when creating an issue instead of configuring each task
          </p>
          <p className="text-sm text-white/45 mt-2">
            {agents.length} agent{agents.length === 1 ? "" : "s"}
            {issueCount > 0 && (
              <span className="text-red-400 ml-2">
                · {issueCount} need{issueCount === 1 ? "s" : ""} attention
              </span>
            )}
          </p>
        </div>
        <AgentConnectionsBar agents={agents} agentDeckOnline={agentDeckOnline} />
      </div>

      <div className="mb-4 overflow-x-auto space-y-2">
        <RuntimeCapacityStrip />
        <HostPowerStatus />
      </div>

      <div className="space-y-3 mb-6">
        {agents.map((agent) => {
          // Show the effective model (incl. pre-NOT-71 legacy columns), same as the edit form.
          const effectiveModel = resolveProfileModel(agent);
          return (
          <div key={agent.id} className="panel flex flex-col sm:flex-row sm:items-start gap-3 justify-between">
            <div className="flex gap-3 min-w-0 flex-1">
              <AgentRuntimeIcon runtime={agent.runtime} />
              <div className="space-y-2 min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-lg font-semibold text-[#E8F6F4]">{agent.name}</span>
                  {!agent.healthy && (
                    <Badge className="bg-red-500/15 text-red-300 border-red-400/30 normal-case">Needs fix</Badge>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Badge className="bg-white/5 text-white/55 border-white/15 normal-case">
                    {runtimeLabel(agent.runtime)}
                  </Badge>
                  {agent.deckName ? (
                    <Badge className="bg-[#92E4DD]/10 text-[#92E4DD] border-[#92E4DD]/25 normal-case">
                      ◆ {agent.deckName}
                    </Badge>
                  ) : agent.deckId ? (
                    <Badge className="bg-white/5 text-white/55 border-white/10 normal-case">
                      ◆ {agent.deckId}
                    </Badge>
                  ) : (
                    <Badge className="bg-white/5 text-white/40 border-white/10 normal-case">No deck</Badge>
                  )}
                  {effectiveModel && (
                    <Badge
                      className="bg-white/5 text-white/50 border-white/10 normal-case truncate max-w-[10rem]"
                      title={effectiveModel}
                    >
                      {effectiveModel}
                    </Badge>
                  )}
                </div>
                {editingId === agent.id && (
                  <div className="space-y-3 pt-2 border-t border-white/10">
                    <label className="block space-y-1">
                      <span className="text-xs text-[#A8C4C0] uppercase">Name</span>
                      <input
                        className="field text-sm"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                      />
                    </label>
                    <AgentConfigFields value={editConfig} onChange={setEditConfig} />
                    {!editConfig.deckId && (
                      <p className="text-xs text-white/45">
                        No deck set — you can still save; this agent stays unhealthy (deck_missing)
                        until box setup sets DEALER_AGENT_DECK.
                      </p>
                    )}
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        disabled={!canSubmitAgentForm(editName, busy)}
                        onClick={() => saveEdit(agent)}
                        className="btn-gold text-sm px-3 py-1.5"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={cancelEdit}
                        className="btn-ghost text-sm px-3 py-1.5"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {agent.issues.length > 0 && (
                  <ul className="text-sm text-red-300/90 space-y-1">
                    {agent.issues.map((issue, i) => (
                      <li key={i}>· {issue.message}</li>
                    ))}
                  </ul>
                )}
                {agent.issues
                  .filter((issue) => issue.code === "usage_capped" || issue.code === "capacity_recheck")
                  .map((issue, i) => (
                    <div key={`cap-${i}`} className="text-sm text-white/60 space-y-1.5 pt-1">
                      <p>
                        Cap account: {issue.capAccount ?? "unknown"}
                        {issue.capObservedAt && (
                          <>
                            {" "}
                            · Observed:{" "}
                            {new Date(issue.capObservedAt).toLocaleString(undefined, {
                              timeZone: issue.capDisplayTimezone,
                            })}
                          </>
                        )}
                        {issue.capObservationSource && (
                          <> · Source: {issue.capObservationSource}</>
                        )}
                      </p>
                      {issue.capProviderResetAt && (
                        <p className="text-white/50">
                          Provider reset:{" "}
                          {new Date(issue.capProviderResetAt).toLocaleString(undefined, {
                            timeZone: issue.capDisplayTimezone,
                          })}
                        </p>
                      )}
                      {issue.capRetryUntil && issue.code === "capacity_recheck" && (
                        <p className="text-white/50">
                          Dealer re-check until:{" "}
                          {new Date(issue.capRetryUntil).toLocaleString(undefined, {
                            timeZone: issue.capDisplayTimezone,
                          })}
                        </p>
                      )}
                      {issue.providerMessage && <p className="text-white/50">{issue.providerMessage}</p>}
                      {issue.probeDiagnostic && (
                        <p className="text-white/45">Probe: {issue.probeDiagnostic}</p>
                      )}
                    </div>
                  ))}
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy || rechecking[agent.id]}
                    onClick={() => recheck(agent)}
                    aria-label={`Re-check capacity for ${agent.name}`}
                    className="btn-ghost text-sm px-3 py-1.5"
                  >
                    {rechecking[agent.id] ? "Re-checking…" : "Re-check capacity"}
                  </button>
                </div>
                {recheckNote[agent.id] && (
                  <p role="status" className="text-sm text-white/70">
                    {recheckNote[agent.id]}
                  </p>
                )}
              </div>
            </div>
            <div className="flex gap-2 shrink-0">
              {editingId !== agent.id && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => startEdit(agent)}
                  className="btn-ghost text-sm px-3 py-1.5"
                >
                  Edit
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => remove(agent)}
                className="btn-ghost text-sm px-3 py-1.5"
              >
                Delete
              </button>
            </div>
          </div>
          );
        })}
      </div>

      {showForm ? (
        <form onSubmit={submit} className="panel space-y-3">
          <h2 className="heading-panel">New Agent</h2>
          <label className="block space-y-1">
            <span className="text-xs text-[#A8C4C0] uppercase">Name</span>
            <input
              className="field"
              placeholder="e.g. Claude · Work"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <AgentConfigFields value={config} onChange={setConfig} />
          {!config.deckId && (
            <p className="text-xs text-white/45">
              No deck set — you can still create this agent; it stays unhealthy (deck_missing)
              until box setup sets DEALER_AGENT_DECK.
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={!canSubmitAgentForm(name, busy)}
              className="btn-gold px-4 py-2"
            >
              {busy ? "Saving…" : "Create agent"}
            </button>
            <button type="button" onClick={() => setShowForm(false)} className="btn-ghost px-4 py-2">
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" onClick={() => setShowForm(true)} className="btn-gold px-4 py-2">
          Add agent
        </button>
      )}
    </div>
  );
}
