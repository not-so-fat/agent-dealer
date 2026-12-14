// NOT-227: pins the shell identity and primary nav order (Issues before
// Reports). NOT-231: product copy is AgentDealer; Monaco is only the
// wordmark font (font-mono token), not replacement copy. ShellHeader is
// pure, so renderToStaticMarkup under MemoryRouter pins the markup without
// a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import React from "react";
// node --import tsx compiles JSX in classic mode: components reference the
// React global at render time.
(globalThis as { React?: unknown }).React ??= React;

// Logo/AgentIcon import image assets that neither Vite (dev-only) nor tsx
// resolves under node:test — stub them before importing the component tree.
register("./test-helpers/asset-stub-hooks.mjs", import.meta.url);

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router-dom");
const { ShellHeader } = await import("./App.js");

function render(
  props: Parameters<typeof ShellHeader>[0] = {
    openHumanActionCount: 0,
    agentCount: 0,
    agentIssueCount: 0,
  },
  initialEntries: string[] = ["/issues"]
): string {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries },
      React.createElement(ShellHeader, props)
    )
  );
}

function wordmarkClass(html: string): string {
  const match = html.match(/<h1[^>]*class="([^"]*)"[^>]*>AgentDealer</);
  assert.ok(match, "wordmark h1 renders AgentDealer with a class attribute");
  return match[1];
}

test("wordmark is exactly AgentDealer and links to /issues", () => {
  const html = render();
  assert.ok(html.includes(">AgentDealer<"), "visible wordmark reads AgentDealer");
  assert.ok(!html.includes(">Monaco<"), "Monaco is not product copy");
  assert.ok(!html.includes("Monaco"), "Monaco appears nowhere in shell markup");
  assert.ok(
    html.includes('aria-label="AgentDealer — go to Issues"'),
    "header link accessible name uses AgentDealer"
  );
  assert.ok(
    html.includes('title="AgentDealer — go to Issues"'),
    "header link title uses AgentDealer"
  );
  assert.ok(html.includes('href="/issues"'), "wordmark still navigates to /issues");
});

test("wordmark renders through the Monaco-backed font-mono token", () => {
  const html = render();
  const cls = wordmarkClass(html);
  assert.ok(
    cls.split(/\s+/).includes("font-mono"),
    `wordmark uses the Monaco-backed font-mono token (got: ${cls})`
  );
  assert.ok(!cls.includes("font-ui-display"), "wordmark does not use the Avenir-backed token");
  const h1Tag = html.slice(html.lastIndexOf("<h1", html.indexOf(">AgentDealer<")), html.indexOf(">AgentDealer<"));
  assert.ok(!/font-family/i.test(h1Tag), "wordmark does not hard-code a font family");
});

test("primary nav orders Issues before Reports, Agents stays separate", () => {
  const html = render();
  const issues = html.indexOf(">Issues");
  const reports = html.indexOf(">Reports<");
  assert.ok(issues !== -1 && reports !== -1, "both nav items render");
  assert.ok(issues < reports, "Issues precedes Reports in DOM order");
  assert.ok(html.includes('href="/reports/execution"'), "Reports route unchanged");
  assert.ok(html.includes('href="/agents"'), "Agents link retained");
  const navBlock = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
  assert.ok(!navBlock.includes("/agents"), "Agents stays outside the primary nav");
});

test("attention badge stays attached to Issues with its count and title", () => {
  const html = render(
    { openHumanActionCount: 3, agentCount: 0, agentIssueCount: 0 },
    ["/issues"]
  );
  const issues = html.indexOf(">Issues");
  const reports = html.indexOf(">Reports<");
  const badge = html.indexOf('title="3 open human actions"');
  assert.ok(badge !== -1, "badge keeps its accessible count/title");
  assert.ok(issues < badge && badge < reports, "badge sits inside the Issues link");
  assert.equal(render().indexOf("open human action"), -1, "no badge when none open");
});

test("active-link routing is unchanged per destination", () => {
  const onIssues = render(
    { openHumanActionCount: 0, agentCount: 0, agentIssueCount: 0 },
    ["/issues"]
  );
  assert.ok(
    onIssues.includes('href="/issues"') && onIssues.includes('aria-current="page"'),
    "Issues is active on /issues"
  );
  const onReports = render(
    { openHumanActionCount: 0, agentCount: 0, agentIssueCount: 0 },
    ["/reports/execution"]
  );
  assert.ok(
    onReports.includes('aria-current="page"') && onReports.includes('href="/reports/execution"'),
    "Reports is active on /reports/execution"
  );
  const onAgents = render(
    { openHumanActionCount: 0, agentCount: 0, agentIssueCount: 0 },
    ["/agents"]
  );
  assert.ok(
    onAgents.includes('aria-current="page"') && onAgents.includes('href="/agents"'),
    "Agents is active on /agents"
  );
});

test("shell chrome preserves focus and responsive wrapping affordances", () => {
  const html = render();
  assert.ok(html.includes("flex-wrap"), "header wraps on narrow widths");
  assert.ok(html.includes("focus-visible:"), "wordmark link shows a focus ring");
});

// NOT-965: at 390px with fallback (non-Monaco) fonts the wordmark plus the
// primary nav measured 418px wide because their group could not wrap. Pin the
// wrap on every header row, with and without open-action/agent badges, and
// keep the wordmark link, nav order and keyboard reachability intact.
function classesOf(html: string, openTag: RegExp): string[] {
  const match = html.match(openTag);
  assert.ok(match, `element matching ${openTag} renders`);
  return match[1].split(/\s+/);
}

function wordmarkGroupClasses(html: string): string[] {
  // The group is the first <div> inside <header>; it holds the wordmark and nav.
  const headerOpen = html.indexOf("<header");
  const group = html.slice(headerOpen).match(/<div class="([^"]*)"/);
  assert.ok(group, "wordmark + nav group renders");
  const groupStart = html.indexOf(group[0], headerOpen);
  assert.ok(groupStart < html.indexOf(">AgentDealer<"), "group precedes the wordmark");
  return group[1].split(/\s+/);
}

for (const [label, props] of [
  ["zero open actions", { openHumanActionCount: 0, agentCount: 0, agentIssueCount: 0 }],
  ["nonzero open actions", { openHumanActionCount: 12, agentCount: 3, agentIssueCount: 2 }],
] as const) {
  test(`header wraps within a 390px viewport with ${label}`, () => {
    const html = render(props);
    const header = classesOf(html, /<header class="([^"]*)"/);
    assert.ok(header.includes("flex-wrap"), "header rows wrap");
    const group = wordmarkGroupClasses(html);
    assert.ok(group.includes("flex-wrap"), `wordmark + nav group wraps (got: ${group.join(" ")})`);
    assert.ok(group.includes("min-w-0"), "wordmark + nav group may shrink below its content width");
    assert.ok(!group.includes("gap-6"), "no fixed both-axis gap that would double on wrap");
    assert.ok(group.includes("gap-x-6"), "desktop horizontal spacing between wordmark and nav is kept");

    // Wordmark link, nav order and keyboard access stay intact.
    assert.ok(html.indexOf(">AgentDealer<") < html.indexOf("<nav"), "wordmark precedes nav");
    assert.ok(html.includes('aria-label="AgentDealer — go to Issues"'), "wordmark link keeps its name");
    const order = ['href="/issues"', 'href="/issues"', 'href="/reports/execution"', 'href="/agents"'];
    let cursor = -1;
    for (const href of order) {
      const next = html.indexOf(href, cursor + 1);
      assert.ok(next > cursor, `${href} follows in DOM (tab) order`);
      cursor = next;
    }
    assert.equal((html.match(/<a /g) ?? []).length, 4, "wordmark, Issues, Reports, Agents are all links");
    assert.ok(!html.includes('tabindex="-1"'), "no header control is removed from the tab order");
    for (const anchor of html.match(/<a [^>]*>/g) ?? []) {
      const cls = anchor.match(/class="([^"]*)"/)?.[1].split(/\s+/) ?? [];
      assert.ok(
        !/\shidden[\s=>]/.test(anchor) && !cls.some((c) => /(^|:)hidden$/.test(c)),
        `header link is never hidden: ${anchor}`
      );
    }

    if (props.openHumanActionCount > 0) {
      const badge = html.indexOf('title="12 open human actions"');
      assert.ok(badge !== -1, "open-action badge renders");
      assert.ok(
        html.indexOf(">Issues") < badge && badge < html.indexOf(">Reports<"),
        "open-action badge stays inside the Issues link"
      );
      assert.ok(html.includes('title="3 configured agents"'), "agent count badge renders");
      assert.ok(html.includes('title="2 need attention"'), "agent attention badge renders");
    } else {
      assert.equal(html.indexOf("open human action"), -1, "no open-action badge when none open");
    }
  });
}

test("shell omits the product mapping subtitle", () => {
  const html = render();
  assert.ok(
    !html.includes("Agent Deck carries the method; Agent Dealer runs the issue queue."),
    "top bar no longer includes the mapping blurb"
  );
});

test("shell header uses compact vertical padding", () => {
  const html = render();
  const header = html.match(/<header class="([^"]*)"/);
  assert.ok(header, "shell header renders");
  assert.ok(header[1].split(/\s+/).includes("py-3"), "header uses compact vertical padding");
  assert.ok(!header[1].split(/\s+/).includes("py-4"), "previous taller padding is removed");
});
