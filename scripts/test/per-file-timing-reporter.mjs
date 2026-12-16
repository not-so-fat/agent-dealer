// NOT-1085: per-file timing reporter for `node --test`.
//
// Node emits, per test file, a file-level `test:complete` event whose
// duration_ms is the child process wall time (spawn → exit, including
// loader/startup cost and any post-test hang from leaked handles) and, on newer
// Node versions, a `test:summary` event whose duration_ms covers only the tests
// themselves. Measured on agent-health.test.ts: 1808ms wall vs 722ms of
// tests — the difference is per-file setup, which is what this profile
// exists to expose. So the reported duration is the complete-event one,
// with counts from the summary or individual results on Node 20. Summary
// duration is the fallback for a file with no complete event. This
// reporter collects both and, at the end of the run, prints them
// slowest-first to its destination. Both test runners wire it alongside
// the default `spec` reporter (stdout), so the CI `Unit tests` log
// carries the profile the NOT-1085 acceptance table is checked against
// — no separate local measurement needed.
import path from "node:path";

const FILE_NAME_RE = /\.test\.(ts|tsx|mts|mjs|js|jsx)$/;

function displayName(file) {
  const cwd = process.cwd();
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith("..") ? rel : file;
}

export default async function* perFileTimingReporter(source) {
  const files = new Map();
  const results = new Map();
  const record = (file, entry) => {
    if (!file) return;
    // Summary events carry an absolute data.file while file-level complete
    // events carry the name as passed on the command line (often relative);
    // normalize so both land on the same record.
    const key = path.resolve(file);
    const prev = files.get(key);
    files.set(key, prev ? { ...prev, ...entry } : entry);
  };

  for await (const event of source) {
    const data = event?.data;
    if (!data) continue;
    if (event.type === "test:pass" || event.type === "test:fail") {
      // Node 20 emits suite results too. Skips and TODOs count as tests
      // but contribute to neither passed nor failed in node:test totals.
      if (!data.file || data.details?.type === "suite") continue;
      const key = path.resolve(data.file);
      const counts = results.get(key) ?? { tests: 0, pass: 0, fail: 0 };
      counts.tests++;
      if (!data.skip && !data.todo) {
        if (event.type === "test:pass") counts.pass++;
        else counts.fail++;
      }
      results.set(key, counts);
    } else if (event.type === "test:summary" && data.file) {
      const prev = files.get(path.resolve(data.file));
      record(data.file, {
        // Provisional: replaced by the file-level complete duration below
        // when that event arrives (it carries loader + exit wall time).
        durationMs: prev?.fromComplete ? prev.durationMs : (data.duration_ms ?? 0),
        testMs: data.duration_ms ?? 0,
        tests: data.counts?.tests,
        pass: data.counts?.passed,
        fail: data.counts?.failed,
        fromComplete: prev?.fromComplete ?? false,
      });
    } else if (
      event.type === "test:complete" &&
      typeof data.name === "string" &&
      FILE_NAME_RE.test(data.name) &&
      data.details
    ) {
      record(data.name, {
        durationMs: data.details.duration_ms ?? 0,
        fromComplete: true,
      });
    }
  }

  // Prefer file summaries regardless of event order. Only attach results
  // to timed files so imported helpers don't create extra profile rows.
  for (const [file, entry] of files) {
    const counts = results.get(file);
    entry.tests ??= counts?.tests ?? 0;
    entry.pass ??= counts?.pass ?? 0;
    entry.fail ??= counts?.fail ?? 0;
  }

  const sorted = [...files.entries()].sort((a, b) => b[1].durationMs - a[1].durationMs);
  const totalMs = sorted.reduce((sum, [, f]) => sum + f.durationMs, 0);
  const lines = [
    `[agent-dealer] per-file test durations (s, slowest first; ${sorted.length} files, summed ${(
      totalMs / 1000
    ).toFixed(1)}s):`,
  ];
  for (const [file, f] of sorted) {
    lines.push(
      `[agent-dealer] per-file ${(f.durationMs / 1000).toFixed(3)}s ${displayName(file)} tests=${f.tests ?? 0} pass=${f.pass ?? 0} fail=${f.fail ?? 0}${
        f.testMs ? ` testTime=${(f.testMs / 1000).toFixed(3)}s` : ""
      }`,
    );
  }
  // NOT-1085 r3: one machine-readable aggregate per suite run. The CI Unit
  // tests step greps these lines and fails a green run whose counts fall
  // below the floors (server >=2918, web >=347), so silently dropped tests
  // cannot pass as a speedup. Keep the format stable: key=value pairs.
  const totals = sorted.reduce(
    (acc, [, f]) => ({
      tests: acc.tests + (f.tests ?? 0),
      pass: acc.pass + (f.pass ?? 0),
      fail: acc.fail + (f.fail ?? 0),
    }),
    { tests: 0, pass: 0, fail: 0 },
  );
  lines.push(
    `[agent-dealer] suite-summary files=${sorted.length} tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} summed=${(totalMs / 1000).toFixed(1)}s`,
  );
  yield `${lines.join("\n")}\n`;
}
