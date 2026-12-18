import { apiFetch } from "./http.js";
import { summarizeHumanAction, type HumanAction } from "@agent-dealer/shared";

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

/** Surfaces the valid choices directly, instead of forcing the caller to decode a
 * JSON-encoded string within the JSON output. Choices come from the shared
 * presentation summary (NOT-288/NOT-1167) so the CLI never offers a choice the
 * web card hides — e.g. `repair` on a legacy budget-spent stale-base hold,
 * whose stored options still carry it but which the server rejects. */
function withChoices(action: HumanAction): HumanAction & { choices: Array<{ choice: string; label: string }> } {
  return { ...action, choices: summarizeHumanAction(action).displayOptions };
}

export async function runActionCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  try {
    if (subcommand === "list") {
      const result = (await apiFetch("/api/human-actions")) as HumanAction[];
      console.log(JSON.stringify(result.map(withChoices), null, 2));
      return 0;
    }
    if (subcommand === "resolve") {
      const id = rest[0];
      const choice = flag(rest, "--choice");
      const resolvedBy = flag(rest, "--by");
      // NOT-314: operator_verification requires a non-empty note (the result,
      // waiver reason, or repair note) — the server 400s without one.
      const note = flag(rest, "--note");
      if (!id || !choice || !resolvedBy) {
        console.error("resolve requires an action id, --choice, and --by");
        return 1;
      }
      const result = await apiFetch(`/api/human-actions/${id}/resolve`, {
        method: "POST",
        body: note?.trim() ? { choice, resolvedBy, note: note.trim() } : { choice, resolvedBy },
      });
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    console.error(`Unknown action subcommand: ${subcommand}`);
    return 1;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}
