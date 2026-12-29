// NOT-1739: `agent-dealer land --repo <repo> --pr <n> --head <sha>` — hand an
// open PR to Dealer's per-repository merge lane. Prints the Dealer issue id
// and exits 0 on acceptance; exits non-zero with the server's reason on
// refusal (closed/merged PR, head mismatch, unresolvable repository).
import { apiFetch } from "./http.js";

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

export async function runLandCommand(args: string[]): Promise<number> {
  const repo = flag(args, "--repo");
  const prRaw = flag(args, "--pr");
  const head = flag(args, "--head");
  const by = flag(args, "--by");
  const prNumber = prRaw !== undefined ? Number(prRaw) : NaN;
  if (!repo || !head || !Number.isInteger(prNumber) || prNumber <= 0) {
    console.error("land requires --repo <repo> --pr <n> --head <sha> [--by <name>]");
    return 1;
  }
  try {
    const result = (await apiFetch("/api/landings", {
      method: "POST",
      body: { repo, prNumber, expectedHeadSha: head, requestedBy: by ?? "cli" },
    })) as { issueId?: unknown; created?: unknown };
    if (typeof result.issueId !== "string" || !result.issueId) {
      console.error("land: server answered without an issue id");
      return 1;
    }
    console.log(result.issueId);
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}
