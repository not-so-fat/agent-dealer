// packages/server/src/adapters/muse-visual-qa.test.ts
//
// NOT-303: the Muse Dev screenshot-path preflight. The unusable verdict must fail
// loudly — naming the RegisterApplication abort and the missing binary — instead
// of letting the worker discover it mid-session.
// NOT-1146: Playwright cache auto-detection, override precedence, and a prompt
// template whose filled receipt the coordinator validator accepts unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkMuseVisualQa,
  MUSE_HEADLESS_SHELL_BIN_ENV,
  museVisualQaPromptSection,
} from "./muse-visual-qa.js";
import {
  parseVisualQaReceipt,
  validateVisualQaReceipt,
  VISUAL_QA_DIR_NAME,
} from "../coordinator/visual-qa.js";

// Same fixture SHA as coordinator/visual-qa.test.ts (HEAD_A).
const HEAD_A = "a".repeat(40);

/** A home dir with no Playwright cache, so discovery can never leak the host's. */
function emptyHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-visualqa-home-"));
}

/** Install a fake Playwright headless shell under `<home>/.cache/ms-playwright/`. */
function installShellFixture(home: string, versions: string[]): string {
  let newestBinary = "";
  for (const version of versions) {
    const binary = path.join(
      home,
      ".cache",
      "ms-playwright",
      `chromium_headless_shell-${version}`,
      "chrome-headless-shell-linux64",
      "chrome-headless-shell"
    );
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "fake-shell");
    if (version === versions[versions.length - 1]) newestBinary = binary;
  }
  return newestBinary;
}

/**
 * Fill the receipt template emitted by `museVisualQaPromptSection`: pull the
 * backticked receipt lines out of the prompt and substitute the placeholders
 * with the fixture SHA, a real/mocks disclosure, and the temporary PNG name.
 */
function fillPromptTemplate(lines: string[], pngName: string): string {
  const template = lines
    .map((l) => l.trim().replace(/^`+/, "").replace(/`+$/, ""))
    .filter((l) =>
      /^(Visual QA:|head:|app:|scenario:|viewports:|commands:|screenshots:|capability:)/.test(l)
    );
  assert.ok(template.some((l) => l.startsWith("Visual QA: verified")), "prompt emits a verified template");
  return template
    .map((l) =>
      l
        .replace("<40-hex handoff SHA>", HEAD_A)
        .replace("<real and mocks disclosure>", "real static file:// build (no mocks)")
        .replace("<path and interaction>", "/index.html — fill the form and submit")
        .replace("<e.g. 1280x800>", "1280x800")
        .replace(
          "<build and capture commands>",
          "npm run build; chrome-headless-shell --screenshot=.agent-dealer-visual-qa/desktop-1280x800.png --window-size=1280,800 file:///wt/dist/index.html"
        )
        .replace(/<name>/g, pngName)
    )
    .join("\n");
}

test("override: unset with no cache is unusable, naming the Chrome.app abort and the missing binary", () => {
  const home = emptyHome();
  try {
    const status = checkMuseVisualQa({ env: { HOME: home }, exists: () => false });
    assert.equal(status.usable, false);
    assert.equal(status.binary, null);
    assert.match(status.reason, /RegisterApplication/);
    assert.match(status.reason, /MUSE_HEADLESS_SHELL_BIN/);
    assert.match(status.reason, /ms-playwright/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("override: configured but absent binary is unusable, naming the path", () => {
  const status = checkMuseVisualQa({
    env: { [MUSE_HEADLESS_SHELL_BIN_ENV]: "/opt/headless/chrome-headless-shell" },
    exists: () => false,
  });
  assert.equal(status.usable, false);
  assert.equal(status.binary, null);
  assert.match(status.reason, /\/opt\/headless\/chrome-headless-shell/);
  assert.match(status.reason, /RegisterApplication/);
});

test("override: configured but non-absolute value is unusable, not treated as a binary", () => {
  const status = checkMuseVisualQa({
    env: { [MUSE_HEADLESS_SHELL_BIN_ENV]: "relative/bin" },
    exists: () => true,
  });
  assert.equal(status.usable, false);
  assert.equal(status.binary, null);
  assert.match(status.reason, /absolute path/);
});

test("override: pre-installed binary present is usable with binary and screenshot flags", () => {
  const status = checkMuseVisualQa({
    env: { [MUSE_HEADLESS_SHELL_BIN_ENV]: "/opt/headless/chrome-headless-shell" },
    exists: (p) => p === "/opt/headless/chrome-headless-shell",
  });
  assert.equal(status.usable, true);
  assert.equal(status.binary, "/opt/headless/chrome-headless-shell");
  assert.ok(status.args.some((a) => a.startsWith("--screenshot=")));
});

test("auto-detection: discovers an installed Playwright headless shell without a pinned version", () => {
  const home = emptyHome();
  try {
    const expected = installShellFixture(home, ["1255", "1259"]);
    const status = checkMuseVisualQa({ env: { HOME: home } });
    assert.equal(status.usable, true);
    // Newest installed revision wins; no version is pinned.
    assert.equal(status.binary, expected);
    assert.match(status.binary!, /chromium_headless_shell-1259\/chrome-headless-shell-linux64\/chrome-headless-shell$/);
    assert.ok(status.args.some((a) => a.startsWith("--screenshot=")));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("auto-detection: isolated cache fixture via homeDir is usable even with an empty env", () => {
  const home = emptyHome();
  try {
    const expected = installShellFixture(home, ["9999"]);
    const status = checkMuseVisualQa({ env: {}, homeDir: home });
    assert.equal(status.usable, true);
    assert.equal(status.binary, expected);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("override: configured absolute path takes precedence over auto-detection", () => {
  const home = emptyHome();
  try {
    installShellFixture(home, ["1259"]);
    const status = checkMuseVisualQa({
      env: { HOME: home, [MUSE_HEADLESS_SHELL_BIN_ENV]: "/opt/headless/chrome-headless-shell" },
      exists: (p) => p === "/opt/headless/chrome-headless-shell",
    });
    assert.equal(status.usable, true);
    assert.equal(status.binary, "/opt/headless/chrome-headless-shell");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("override: invalid configured path is not masked by auto-detection", () => {
  const home = emptyHome();
  try {
    installShellFixture(home, ["1259"]);
    const relative = checkMuseVisualQa({
      env: { HOME: home, [MUSE_HEADLESS_SHELL_BIN_ENV]: "relative/bin" },
    });
    assert.equal(relative.usable, false);
    assert.match(relative.reason, /absolute path/);
    const missing = checkMuseVisualQa({
      env: { HOME: home, [MUSE_HEADLESS_SHELL_BIN_ENV]: "/opt/headless/missing-shell" },
    });
    assert.equal(missing.usable, false);
    assert.match(missing.reason, /\/opt\/headless\/missing-shell/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("override: blank value counts as unset and falls through to auto-detection", () => {
  const home = emptyHome();
  try {
    const expected = installShellFixture(home, ["1259"]);
    const status = checkMuseVisualQa({
      env: { HOME: home, [MUSE_HEADLESS_SHELL_BIN_ENV]: "  " },
    });
    assert.equal(status.usable, true);
    assert.equal(status.binary, expected);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("unusable prompt section: forbids Chrome.app probing, declares out of scope, requires the unavailable receipt", () => {
  const home = emptyHome();
  let status;
  try {
    status = checkMuseVisualQa({ env: { HOME: home }, exists: () => false });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const text = museVisualQaPromptSection(status).join("\n");
  assert.match(text, /## Visual QA/);
  assert.match(text, /Google Chrome\.app/);
  assert.match(text, /RegisterApplication/);
  assert.match(text, /do not spend steps probing/i);
  assert.match(text, /out of scope/i);
  assert.match(text, /Visual QA: unavailable/);
  assert.match(text, /capability: browser launch unavailable —/);
  assert.match(text, /capability: loopback listen unavailable \(EPERM\)/);
  assert.match(text, /CI or an operator/);
  assert.match(text, /Visual QA: not_required/);
  assert.doesNotMatch(text, /--disable-sandbox/);
  assert.doesNotMatch(text, /--yolo/);
});

test("usable prompt section: names the binary and still forbids Google Chrome.app", () => {
  const lines = museVisualQaPromptSection({
    usable: true,
    binary: "/opt/headless/chrome-headless-shell",
    args: ["--screenshot=<png>", "--window-size=1280,800"],
    reason: "pre-installed headless shell",
  });
  const text = lines.join("\n");
  assert.match(text, /\/opt\/headless\/chrome-headless-shell/);
  assert.match(text, /--screenshot=/);
  assert.match(text, /Google Chrome\.app/);
  assert.match(text, /Visual QA:/);
});

test("receipt: usable prompt permits only real static file:// builds at final HEAD with the full receipt template", () => {
  const home = emptyHome();
  let lines: string[];
  try {
    installShellFixture(home, ["1259"]);
    lines = museVisualQaPromptSection(checkMuseVisualQa({ env: { HOME: home } }));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const text = lines.join("\n");
  assert.match(text, /file:\/\//);
  assert.match(text, /real static build/i);
  assert.match(text, /final HEAD/);
  assert.match(text, /Visual QA: verified/);
  assert.match(text, /head: <40-hex handoff SHA>/);
  assert.match(text, /app: <real and mocks disclosure>/);
  assert.match(text, /scenario: <path and interaction>/);
  assert.match(text, /viewports: <e\.g\. 1280x800>/);
  assert.match(text, /commands: <build and capture commands>/);
  assert.match(text, /screenshots: \.agent-dealer-visual-qa\/<name>\.png/);
  assert.match(text, /nonempty PNGs/);
  assert.match(text, /transient and uncommitted/);
  assert.match(text, /never commit/i);
  assert.match(text, /Visual QA: unavailable/);
  assert.match(text, /capability: loopback listen unavailable \(EPERM\)/);
  assert.match(text, /stop without retries/);
  assert.match(text, /CI or an operator/);
  assert.match(text, /Visual QA: not_required/);
});

test("receipt: filled prompt template parses and validates against the coordinator contract", () => {
  const status: ReturnType<typeof checkMuseVisualQa> = {
    usable: true,
    binary: "/opt/headless/chrome-headless-shell",
    args: ["--screenshot=<png>", "--window-size=1280,800"],
    reason: "pre-installed headless shell",
  };
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-visualqa-wt-"));
  try {
    const pngRel = `${VISUAL_QA_DIR_NAME}/desktop-1280x800.png`;
    fs.mkdirSync(path.join(worktree, VISUAL_QA_DIR_NAME), { recursive: true });
    fs.writeFileSync(path.join(worktree, pngRel), "png-bytes");
    const conclusion = `Implemented the widget and its tests.\n\n${fillPromptTemplate(museVisualQaPromptSection(status), "desktop-1280x800")}\n`;
    const parsed = parseVisualQaReceipt(conclusion);
    assert.equal(parsed.found, true);
    assert.ok(parsed.found && parsed.receipt);
    assert.equal(parsed.receipt.status, "verified");
    assert.equal(parsed.receipt.headSha, HEAD_A);
    assert.deepEqual(parsed.receipt.screenshots, [pngRel]);
    assert.deepEqual(validateVisualQaReceipt(parsed.receipt, { expectedHeadSha: HEAD_A, worktreePath: worktree }), {
      ok: true,
    });
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("receipt: unavailable alternative with the loopback capability validates", () => {
  const conclusion = [
    `Implemented the widget and its tests.`,
    ``,
    `Visual QA: unavailable`,
    `capability: loopback listen unavailable (EPERM)`,
    ``,
  ].join("\n");
  const parsed = parseVisualQaReceipt(conclusion);
  assert.equal(parsed.found, true);
  assert.ok(parsed.found && parsed.receipt);
  assert.equal(parsed.receipt.status, "unavailable");
  assert.equal(parsed.receipt.capability, "loopback listen unavailable (EPERM)");
  assert.deepEqual(validateVisualQaReceipt(parsed.receipt, { expectedHeadSha: HEAD_A, worktreePath: "/none" }), {
    ok: true,
  });
});

test("receipt: missing-browser unavailable line from the unusable prompt validates with its concrete reason", () => {
  const home = emptyHome();
  let status: ReturnType<typeof checkMuseVisualQa>;
  try {
    status = checkMuseVisualQa({ env: { HOME: home }, exists: () => false });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const text = museVisualQaPromptSection(status).join("\n");
  const capabilityMatch = text.match(/capability: browser launch unavailable — [^`]+/);
  assert.ok(capabilityMatch, "unusable prompt emits a concrete capability line");
  const capabilityLine = capabilityMatch[0].trim();
  const parsed = parseVisualQaReceipt(`Done.\n\nVisual QA: unavailable\n${capabilityLine}\n`);
  assert.ok(parsed.found && parsed.receipt);
  assert.equal(parsed.receipt.status, "unavailable");
  assert.match(parsed.receipt.capability!, /no headless shell installed/);
  assert.deepEqual(validateVisualQaReceipt(parsed.receipt, { expectedHeadSha: HEAD_A, worktreePath: "/none" }), {
    ok: true,
  });
});
