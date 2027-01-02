#!/usr/bin/env node
// NOT-1414: verify Dealer's copied Runner contract (contract/) against the
// pinned Runner package. The copy's hash is recorded beside the copy in
// contract/SOURCE.md; this check recomputes it (a tampered or regenerated
// copy fails) and, when the pinned package ships contract/, compares the
// two hashes (a mismatch fails the build).
//
// Pinned package resolution, in order:
//   1. $AGENT_DEALER_RUNNER_PACKAGE_DIR/contract
//   2. <repo>/node_modules/@not-so-fat/agent-runner/contract
//   3. the package root of the `agent-runner` binary on PATH
//      (bin/agent-runner.js -> package root)
//
// Until a published Runner release ships contract/, resolution finds a
// package without it (or no package at all): the check then prints a
// visible WARNING and passes on the recorded hash alone. Once the pin
// ships contract/, a mismatch is a hard failure.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const COPY_DIR = join(repoRoot, "contract");
const SOURCE_FILE = "SOURCE.md";

/** sha256 over sorted relative paths + NUL + bytes + NUL (SOURCE.md and the Dealer-owned itsaplan/ replies excluded). */
export function hashContractDir(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(dir);
  const rels = files
    .map((f) => relative(dir, f).split("\\").join("/"))
    // SOURCE.md is this note; itsaplan/ holds Dealer's own NOT-1953 saved
    // replies (not part of the Runner copy) — both sit outside the hash.
    .filter((rel) => rel !== SOURCE_FILE && !rel.startsWith("itsaplan/"))
    .sort();
  const hash = createHash("sha256");
  for (const rel of rels) {
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(readFileSync(join(dir, rel)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function recordedHash() {
  const text = readFileSync(join(COPY_DIR, SOURCE_FILE), "utf8");
  const match = /Copy hash \(sha256\): `([0-9a-f]{64})`/.exec(text);
  return match ? match[1] : null;
}

function packageVersion(packageDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

function resolvePinnedPackageDir() {
  const override = process.env.AGENT_DEALER_RUNNER_PACKAGE_DIR?.trim();
  if (override) return override;
  const local = join(repoRoot, "node_modules", "@not-so-fat", "agent-runner");
  if (existsSync(join(local, "package.json"))) return local;
  try {
    const bin = execFileSync("which", ["agent-runner"], { encoding: "utf8" }).trim();
    if (bin) {
      const resolved = realpathSync(bin);
      const root = join(dirname(resolved), "..");
      if (existsSync(join(root, "package.json"))) return root;
    }
  } catch {
    // No agent-runner on PATH: fall through to the warning path.
  }
  return null;
}

export function main() {
  const recorded = recordedHash();
  if (!recorded) {
    console.error("runner contract check FAILED: no recorded copy hash in contract/SOURCE.md");
    return 1;
  }
  const copyHash = hashContractDir(COPY_DIR);
  if (copyHash !== recorded) {
    console.error(
      `runner contract check FAILED: copied contract/ hash ${copyHash} does not match the hash recorded in contract/SOURCE.md (${recorded}); ` +
        "the copy was modified or regenerated — re-copy from agent-runner and update SOURCE.md"
    );
    return 1;
  }
  const packageDir = resolvePinnedPackageDir();
  const pinnedContract = packageDir ? join(packageDir, "contract") : null;
  if (!pinnedContract || !existsSync(pinnedContract)) {
    const version = packageDir ? packageVersion(packageDir) : null;
    console.warn(
      `WARNING: pinned Runner package ${version ? `(version ${version}) ` : ""}at ${packageDir ?? "(not found)"} does not ship contract/ yet; ` +
        `verifying Dealer's copy against its recorded hash only (${recorded}). ` +
        "This warning goes away (and a mismatch starts failing) once the pinned Runner release ships contract/."
    );
    return 0;
  }
  const pinnedHash = hashContractDir(pinnedContract);
  if (pinnedHash !== copyHash) {
    console.error(
      `runner contract check FAILED: pinned Runner package contract/ hash ${pinnedHash} does not match Dealer's copied contract/ hash ${copyHash}; ` +
        "re-copy contract/ from the pinned Runner version and update contract/SOURCE.md"
    );
    return 1;
  }
  console.log(`runner contract check ok: copied contract/ matches pinned Runner package (${copyHash})`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exit(main());
}
