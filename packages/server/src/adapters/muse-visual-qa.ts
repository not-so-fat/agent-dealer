// packages/server/src/adapters/muse-visual-qa.ts
//
// NOT-303: Muse Dev visual-QA screenshot-path preflight.
// NOT-1146: Playwright shell auto-discovery + valid structured receipts.
//
// `Google Chrome.app` headless cannot run inside a Muse developer session: every
// launch aborts at macOS process registration
// (`TransformProcessType -> _RegisterApplication`, SIGABRT/exit 134, no output, no
// file) under the Muse sandbox, and `--no-sandbox` only disables Chrome's own
// sandbox so it cannot help. Evidence:
// `docs/evaluations/muse-code/chrome-headless-screenshot.md`.
//
// Muse Dev CAN render local HTML with a non-AppKit headless shell, so static UI
// checks are in scope by default. This module resolves, coordinator-side and
// before the session starts, which screenshot path a Muse developer worker
// gets. It never launches a browser and never touches the sandbox:
//
// 1. An explicit operator override `MUSE_HEADLESS_SHELL_BIN` (absolute path)
//    takes precedence. An invalid or missing override keeps its loud
//    diagnostic — discovery never silently masks a broken override.
// 2. With the override unset, auto-discovery finds an installed Playwright
//    headless shell at
//    `~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell`
//    with no pinned version (the newest installed revision wins). The binary
//    cannot be fetched in-session because the developer sandbox network is
//    restricted, so only a pre-installed shell counts.
// 3. Otherwise the verdict is unusable-with-reason (fail loud, so the worker
//    reads it in its prompt instead of discovering the abort mid-session).
//
// The prompt section (NOT-1146) asks only for REAL static `file://` builds at
// the final HEAD and a structured receipt the coordinator validator accepts
// (`Visual QA: verified` + `head:`/`app:`/`scenario:`/`viewports:`/`commands:`/
// `screenshots:` lines). A page that needs a server stops without retries with
// `Visual QA: unavailable` + `capability: loopback listen unavailable (EPERM)`,
// routing rendered proof to CI or an operator; a missing browser uses the same
// unavailable format with its concrete reason; no UI change uses
// `Visual QA: not_required`. The receipt contract itself lives in
// `coordinator/visual-qa.ts` and is unchanged here.
//
// Deliberately NOT covered: widening the Muse sandbox, a coordinator-side
// screenshot step, and how Cursor/Claude/Codex workers run Chrome.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Operator override: absolute path to a pre-installed headless shell binary. */
export const MUSE_HEADLESS_SHELL_BIN_ENV = "MUSE_HEADLESS_SHELL_BIN";

/** Playwright's own cache override; when set (absolute) it is searched before `~/.cache`. */
export const PLAYWRIGHT_BROWSERS_PATH_ENV = "PLAYWRIGHT_BROWSERS_PATH";

/** Phase 1 evidence behind the default verdict. */
export const MUSE_VISUAL_QA_DOC = "docs/evaluations/muse-code/chrome-headless-screenshot.md";

/** The abort every `Google Chrome.app` headless launch dies with in-sandbox. */
export const MUSE_CHROME_APP_ABORT =
  "TransformProcessType -> _RegisterApplication (SIGABRT, exit 134)";

/** Worktree-relative Playwright cache glob the auto-discovery searches (no pinned version). */
export const PLAYWRIGHT_HEADLESS_SHELL_GLOB =
  "chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell";

export interface MuseVisualQaStatus {
  /** True only when a pre-installed or auto-discovered headless shell binary is present. */
  usable: boolean;
  /** The binary the worker prompt names. Null when unusable. */
  binary: string | null;
  /** Suggested flags after the binary (`--screenshot=<png> <url>` shape). Empty when unusable. */
  args: string[];
  /** Human-readable verdict; the unusable reason names the abort and the missing binary. */
  reason: string;
}

export interface MuseVisualQaCheckOptions {
  env?: NodeJS.ProcessEnv;
  /** Filesystem probe; tests inject a stub, production uses `fs.existsSync`. */
  exists?: (path: string) => boolean;
  /** Directory listing for auto-discovery; tests inject a stub, production uses `fs.readdirSync`. */
  readdir?: (dir: string) => string[];
  /** Home directory for `~/.cache/ms-playwright` discovery. Defaults to `env.HOME`
   * (or `os.homedir()` only when no env object was supplied at all). */
  homeDir?: string;
  /** Explicit Playwright cache root (the `ms-playwright` directory itself).
   * Takes precedence over `PLAYWRIGHT_BROWSERS_PATH` and `~/.cache/ms-playwright`. */
  playwrightCacheDir?: string;
}

function versionRank(entry: string): number {
  const m = entry.match(/(\d+)\s*$/);
  return m ? Number.parseInt(m[1]!, 10) : -1;
}

/**
 * Find the newest installed Playwright headless shell under the given cache
 * roots. Returns null when no root lists a `chromium_headless_shell-*` entry
 * whose linux64 binary passes the `exists` probe. Never throws: a missing or
 * unreadable cache is simply "not installed".
 */
function discoverPlaywrightHeadlessShell(opts: {
  env: NodeJS.ProcessEnv;
  envSupplied: boolean;
  exists: (path: string) => boolean;
  readdir: (dir: string) => string[];
  homeDir?: string;
  playwrightCacheDir?: string;
}): string | null {
  const roots: string[] = [];
  if (opts.playwrightCacheDir) roots.push(opts.playwrightCacheDir);
  const browsersPath = opts.env[PLAYWRIGHT_BROWSERS_PATH_ENV]?.trim();
  if (browsersPath && path.isAbsolute(browsersPath)) roots.push(browsersPath);
  const xdg = opts.env.XDG_CACHE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) roots.push(path.join(xdg, "ms-playwright"));
  const home =
    opts.homeDir ??
    (opts.env.HOME?.trim() || (opts.envSupplied ? null : os.homedir())) ??
    null;
  if (home) roots.push(path.join(home, ".cache", "ms-playwright"));

  for (const root of roots) {
    let entries: string[];
    try {
      entries = opts.readdir(root);
    } catch {
      continue;
    }
    const candidates = entries
      .filter((name) => /^chromium_headless_shell-/.test(name))
      .sort((a, b) => versionRank(b) - versionRank(a) || b.localeCompare(a));
    for (const entry of candidates) {
      const binary = path.join(root, entry, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (opts.exists(binary)) return binary;
    }
  }
  return null;
}

/**
 * Resolve the screenshot path for a Muse developer worker. Pure apart from the
 * injected probes; never spawns anything (probing `Google Chrome.app` would
 * only mint another crash report).
 */
export function checkMuseVisualQa(opts: MuseVisualQaCheckOptions = {}): MuseVisualQaStatus {
  const envSupplied = opts.env !== undefined;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fs.existsSync;
  const readdir = opts.readdir ?? ((dir: string) => fs.readdirSync(dir));
  const configured = env[MUSE_HEADLESS_SHELL_BIN_ENV]?.trim() || null;
  if (configured) {
    if (!path.isAbsolute(configured)) {
      return {
        usable: false,
        binary: null,
        args: [],
        reason:
          `${MUSE_HEADLESS_SHELL_BIN_ENV} must be an absolute path (got a non-absolute value) — ` +
          `no headless shell configured, and Google Chrome.app headless aborts in-session ` +
          `(${MUSE_CHROME_APP_ABORT}); see ${MUSE_VISUAL_QA_DOC}`,
      };
    }
    if (!exists(configured)) {
      return {
        usable: false,
        binary: null,
        args: [],
        reason:
          `headless shell not found at ${MUSE_HEADLESS_SHELL_BIN_ENV} (${configured}) — ` +
          `no screenshot path is installed, and Google Chrome.app headless aborts in-session ` +
          `(${MUSE_CHROME_APP_ABORT}); see ${MUSE_VISUAL_QA_DOC}`,
      };
    }
    return {
      usable: true,
      binary: configured,
      args: ["--screenshot=<png>", "--window-size=1280,800"],
      reason: `pre-installed headless shell at ${configured}`,
    };
  }
  const discovered = discoverPlaywrightHeadlessShell({
    env,
    envSupplied,
    exists,
    readdir,
    homeDir: opts.homeDir,
    playwrightCacheDir: opts.playwrightCacheDir,
  });
  if (discovered) {
    return {
      usable: true,
      binary: discovered,
      args: ["--screenshot=<png>", "--window-size=1280,800"],
      reason: `auto-discovered headless shell at ${discovered} (Playwright cache; ${MUSE_HEADLESS_SHELL_BIN_ENV} is unset)`,
    };
  }
  return {
    usable: false,
    binary: null,
    args: [],
    reason:
      `no headless shell installed (${MUSE_HEADLESS_SHELL_BIN_ENV} is unset and no Playwright shell was found at ` +
      `~/.cache/ms-playwright/${PLAYWRIGHT_HEADLESS_SHELL_GLOB} — it must be pre-installed on the host because ` +
      `the developer sandbox network is restricted), and Google Chrome.app headless aborts in-session ` +
      `(${MUSE_CHROME_APP_ABORT}); see ${MUSE_VISUAL_QA_DOC}`,
  };
}

function chromeAppWarningLines(): string[] {
  return [
    `- Never launch \`Google Chrome.app\` headless here: every launch aborts at startup`,
    `  (${MUSE_CHROME_APP_ABORT}, no output, no file) under the Muse sandbox.`,
    `  \`--no-sandbox\` only disables Chrome's own sandbox and cannot help.`,
  ];
}

/**
 * Worker-prompt section for a Muse developer session. The usable variant
 * permits only real static `file://` builds at the final HEAD and asks for the
 * structured receipt the coordinator validator accepts; needing a server or a
 * failed browser launch stops without retries in the `unavailable` format.
 * The unusable variant forbids probing and asks for the same unavailable
 * format with the concrete missing-shell reason, so review evidence states it
 * instead of reading a missing screenshot as a pass.
 */
export function museVisualQaPromptSection(status: MuseVisualQaStatus): string[] {
  if (status.usable && status.binary) {
    return [
      `## Visual QA (screenshots)`,
      `A headless shell is available: \`${status.binary}\`. Muse Dev can render local HTML with it, so static UI checks are in scope by default — for UI-visible changes, capture screenshots with it.`,
      `- Permit ONLY a real static build at the final HEAD: build the static app and open the built page via \`file://\` (for example \`file://<abs-path-to-built-page>\`). Do not start a server for visual QA — loopback \`listen()\` fails with EPERM in this sandbox. A new commit invalidates earlier rendered evidence: capture at the final HEAD and name it with \`git rev-parse HEAD\`.`,
      `- Use the REAL built app, not mocks, unless an acceptance criterion explicitly permits mocks — disclose either way in \`app:\`. Suggested capture per viewport: \`${status.binary} --screenshot=.agent-dealer-visual-qa/<name>.png --window-size=1280,800 file://<abs-path-to-built-page>\` (adjust the window size per viewport).`,
      `- Save nonempty PNGs at worktree-relative paths under \`.agent-dealer-visual-qa/\` (for example \`.agent-dealer-visual-qa/desktop-1280x800.png\`). Keep them transient and uncommitted: the coordinator collects and deletes that directory — never commit screenshots.`,
      ...chromeAppWarningLines(),
      `End your implementation conclusion with a structured receipt block, each field on its own line:`,
      `\`Visual QA: verified\``,
      `\`head: <40-hex handoff SHA>\``,
      `\`app: <real and mocks disclosure>\``,
      `\`scenario: <path and interaction>\``,
      `\`viewports: <e.g. 1280x800>\``,
      `\`commands: <build and capture commands>\``,
      `\`screenshots: .agent-dealer-visual-qa/<name>.png\``,
      `If the page requires a server, stop without retries and end instead with \`Visual QA: unavailable\` followed on its own line by \`capability: loopback listen unavailable (EPERM)\`, routing the check to CI or an operator. Use the same unavailable format — \`Visual QA: unavailable\` plus a \`capability:\` line naming the concrete reason — when the browser launch itself fails. Use \`Visual QA: not_required\` when the change has no UI-visible surface.`,
      ``,
    ];
  }
  return [
    `## Visual QA (screenshots)`,
    `Headless visual QA does not work inside this session — do not spend steps probing it:`,
    ...chromeAppWarningLines(),
    `- ${status.reason}`,
    `Visual QA is out of scope for this session: never read the absence of a screenshot as`,
    `a pass. End your implementation conclusion with the unavailable receipt format —`,
    `\`Visual QA: unavailable\` followed on its own line by \`capability: <concrete reason>\``,
    `(for this session: \`capability: browser launch unavailable — ${status.reason}\`),`,
    `routing the check to CI or an operator. If a server were required it would likewise`,
    `stop without retries as \`capability: loopback listen unavailable (EPERM)\`. Use`,
    `\`Visual QA: not_required\` when the change has no UI-visible surface.`,
    ``,
  ];
}
