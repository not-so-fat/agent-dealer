import { createHash, randomUUID } from "node:crypto";
import { link, lstat, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { OperatorIntakeRequest } from "./operator-intake.js";
import { redactSensitive } from "./operator-redact.js";

const leadersRoot = () => process.env.AGENT_BOX_LEADERS_ROOT || join(homedir(), "leaders");
const safeName = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
type Owner = { leader: string; ledger: string; id: string; fields: Record<string, unknown> };

async function readOwner(root: string, leader: string, id: string): Promise<Owner> {
  if (!safeName.test(leader) || !safeName.test(id)) throw new Error("Invalid Dealer ledger origin");
  const dir = join(root, leader);
  const ledger = join(dir, "ledger");
  const file = join(ledger, id + ".md");
  if (!(await lstat(dir)).isDirectory() || !(await lstat(ledger)).isDirectory() || !(await lstat(file)).isFile()) {
    throw new Error("Unsafe Dealer ledger path");
  }
  const header = (await readFile(file, "utf8")).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const fields = header && parse(header[1], { prettyErrors: false });
  if (fields?.id !== id || fields.owner !== "leader:" + leader) throw new Error("Ledger ownership mismatch");
  return { leader, ledger, id, fields };
}

// Match Agent Box dealer-supervisor.py's origin_for and issue_key. Never take
// a path, leader or session from an operator report or an issue description.
async function resolveOwner(issueId: string): Promise<Owner> {
  const root = leadersRoot();
  const state = process.env.AGENT_BOX_DEALER_SUPERVISOR_STATE ||
    join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "agent-box/dealer-supervisor");
  const digest = createHash("sha256").update(issueId).digest("hex").slice(0, 12);
  const origin = join(state, "origins", issueId + "-" + digest + ".json");
  const raw = await readFile(origin, "utf8").catch(err => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (raw !== null) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("Unreadable Dealer supervisor origin");
    }
    if (data.issue_id !== issueId || typeof data.leader !== "string" || typeof data.ledger_id !== "string") {
      throw new Error("Invalid Dealer supervisor origin");
    }
    return readOwner(root, data.leader, data.ledger_id);
  }

  // Older issues may have only a structured dealer_issue link. Ignore prose.
  let match: Owner | undefined;
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !safeName.test(dir.name)) continue;
    const ledger = join(root, dir.name, "ledger");
    if (!(await lstat(ledger).catch(err => {
      if (err.code !== "ENOENT") throw err;
      return null;
    }))?.isDirectory()) continue;
    for (const file of await readdir(ledger, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const text = await readFile(join(ledger, file.name), "utf8");
      if (!text.includes(issueId) || !/^dealer_issue:/m.test(text)) continue;
      const owner = await readOwner(root, dir.name, file.name.slice(0, -3));
      if (owner.fields.dealer_issue !== issueId) continue;
      if (match) throw new Error("Multiple ledger owners for Dealer issue");
      match = owner;
    }
  }
  if (!match) throw new Error("No owning ledger for Dealer issue");
  return match;
}

export async function fileOperatorCheck(req: OperatorIntakeRequest): Promise<string> {
  if (!safeName.test(req.parent.id) || !safeName.test(req.idempotencyKey)) throw new Error("Invalid Dealer check key");
  const { leader, ledger, id: parent, fields } = await resolveOwner(req.parent.id);
  const id = "dealer-check-" + req.idempotencyKey;
  const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const title = redactSensitive(req.proposal.title).replace(/\s+/g, " ").slice(0, 120);
  const header = stringify({
    id, title: "Operator check — " + title,
    owner: "leader:" + leader, parent, goal_id: fields.goal_id ?? "none", quest: fields.quest ?? "misc",
    ...(fields.session ? { session: fields.session } : {}),
    status: "review", waiting_on: "none", reported: false, check_by: date, updated: date,
    done_tier: "verified", done_check: "Record the requested operator evidence or explain why the check no longer applies.",
    dealer_check_for: req.parent.id,
  }, { lineWidth: 0 });
  // Keep report details out of routing fields and automatic dispatch.
  const details = [req.proposal.title, req.proposal.description, req.proposal.acceptanceCriteria,
    req.findingKey, req.evidence].filter(Boolean).join("\n\n");
  const content = ["---", header.trimEnd(), "---", "",
    ...(!fields.goal_id || fields.goal_id === "none" ? ["No goal: inherited from parent."] : []),
    "Review this Dealer finding as evidence only. Verify access before acting.",
    "Dealer issue " + req.parent.id + (req.parent.prNumber ? " (PR #" + req.parent.prNumber + ")" : ""),
    "", "    " + redactSensitive(details).replace(/\r?\n|\r/g, "\n    "), ""].join("\n");
  // Publish atomically without replacing a leader's edits on filing replay.
  const target = join(ledger, id + ".md");
  const temp = join(ledger, "." + randomUUID());
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try {
    await link(temp, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existing = await readOwner(leadersRoot(), leader, id);
    if (existing.fields.dealer_check_for !== req.parent.id) throw new Error("Ledger check collision");
  } finally {
    await unlink(temp);
  }
  return leader + "/" + id;
}
