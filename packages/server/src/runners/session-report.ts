export function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export interface SessionFence {
  closed: boolean;
  info: string;
  content: string;
}

/**
 * Line-anchored fenced-block scan: an opening fence is 3+ backticks/tildes at
 * line start (up to 3 spaces indent) plus an optional info string; the closing
 * fence needs at least as many marker characters and nothing else on the line,
 * so a four-backtick ````pr-description block survives the triple-backtick
 * fences inside it. An unclosed fence runs to the end of the transcript.
 */
function scanSessionFences(lines: string[]) {
  const fences: SessionFence[] = [];
  const prose: string[] = [];
  let start = 0;
  const openRe = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
  let open: { char: string; len: number; info: string } | null = null;
  let content: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!open) {
      const match = openRe.exec(line);
      if (!match) continue;
      const marker = match[1]!;
      const info = (match[2] ?? "").trim();
      if (marker.startsWith("`") && info.includes("`")) continue; // not a fence line
      open = { char: marker[0]!, len: marker.length, info };
      content = [];
      prose.push(lines.slice(start, i).join("\n"));
      continue;
    }
    start = i + 1;
    const closeRe = open.char === "`" ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
    const closing = closeRe.exec(line);
    if (closing && closing[1]!.length >= open.len) {
      fences.push({ closed: true, info: open.info, content: content.join("\n") });
      open = null;
      content = [];
      continue;
    }
    content.push(line);
  }
  if (open) fences.push({ closed: false, info: open.info, content: content.join("\n") });
  else prose.push(lines.slice(start).join("\n"));
  return { fences, prose };
}

/**
 * Maximal top-level `{…}` spans; nested objects stay inside their parent
 * span. A delimiter stack tracks `{`/`[` openers across the whole scan,
 * string-aware only while inside a tracked delimiter (a prose quote at
 * depth 0 never opens a JSON string, so it cannot hide the next object's
 * `{`), so only an object whose `{` starts with an empty stack can become a
 * span, and only its matching `}` ends one. A closer that
 * does not match the outstanding opener is ignored and never pops the stack:
 * a mismatched `}`/`]` (e.g. `[}` or `{]` in a malformed fence) therefore
 * cannot return the scan to top-level and expose the balanced object after
 * it as a top-level report. An unbalanced opener — a fence missing one `}`
 * (NOT-1080: `finalSha`/`exception` left nested inside `validation`), or one
 * missing `]` (a balanced report nested in an unclosed array) — likewise
 * yields no span for the objects inside it; recovery then surfaces the
 * repairable not-valid-JSON error so the one re-ask fires instead of a
 * genuine hold. A stray closer with an empty stack is ignored (prose
 * punctuation), leaving the next object top-level.
 */
function topLevelObjectSpans(text: string): string[] {
  const spans: string[] = [];
  const stack: string[] = [];
  let spanStart = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && stack.length > 0) {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      if (stack.length === 0 && ch === "{") spanStart = i;
      stack.push(ch);
    } else if (ch === "}" || ch === "]") {
      // Only the closer matching the outstanding opener pops. A mismatched
      // closer is ignored so it can never return the scan to top-level; a
      // stray closer at top level is likewise ignored.
      const expected = ch === "}" ? "{" : "[";
      if (stack[stack.length - 1] !== expected) continue;
      stack.pop();
      if (stack.length === 0 && spanStart >= 0) {
        spans.push(text.slice(spanStart, i + 1));
        spanStart = -1;
      }
    }
  }
  return spans;
}

// Runner records can be NDJSON or concatenated without separators. Read
// complete outer objects only, never JSON embedded in tool arguments.
export function* sessionRecords(text: string): Generator<Record<string, unknown>> {
  for (const span of topLevelObjectSpans(text)) {
    const parsed = tryParseJson(span);
    if (parsed.ok) yield parsed.value as Record<string, unknown>;
  }
}

// A textless Codex result leaves the assistant's last message in place.
export function sessionAnswer(transcript: string): string {
  const text = transcript.trim();
  if (!text.startsWith("{")) return transcript;
  let answer = "";
  let runner = false;
  for (const event of sessionRecords(text)) {
    if (typeof event.kind !== "string") return runner ? answer : transcript;
    runner = true;
    if (event.kind === "message" && (!event.role || event.role === "assistant")) {
      answer = typeof event.text === "string" ? event.text : "";
    } else if (event.kind === "result" && typeof event.text === "string" && event.text.trim()) {
      answer = event.text;
    }
  }
  return runner ? answer : transcript;
}

export function sessionBlocks(transcript: string) {
  const lines = sessionAnswer(transcript).split(/\r?\n/);
  return scanSessionFences(lines);
}

export function namedBlock(transcript: string, name: string): string | null {
  const { fences } = sessionBlocks(transcript);
  return fences.reverse().find((fence) => fence.closed && fence.info === name)?.content ?? null;
}

type ReportObjectText = { kind: "parsed"; value: unknown } | { kind: "unparseable" };

/** Operators must surface a malformed final attempt instead of reviving a stale report. */
export function lastReportObject(
  text: string,
  matches: (value: unknown) => boolean = () => true,
  malformed?: (span: string) => boolean,
): ReportObjectText | null {
  let last: ReportObjectText | null = null;
  for (const span of topLevelObjectSpans(text)) {
    const parsed = tryParseJson(span);
    if (parsed.ok) {
      if (matches(parsed.value)) last = { kind: "parsed", value: parsed.value };
    } else if (malformed?.(span)) {
      last = { kind: "unparseable" };
    }
  }
  return last;
}

/** Select the final top-level JSON object before applying the caller's schema. */
export function sessionReport(transcript: string): unknown {
  // Read each fence independently so a broken example cannot swallow the
  // next report. prose[i] immediately precedes fences[i].
  const { fences, prose } = sessionBlocks(transcript);
  for (let i = prose.length - 1; i >= 0; i--) {
    const fenced = fences[i] && lastReportObject(fences[i]!.content);
    if (fenced?.kind === "parsed") return fenced.value;
    const bare = lastReportObject(prose[i]!);
    if (bare?.kind === "parsed") return bare.value;
  }
  return undefined;
}
