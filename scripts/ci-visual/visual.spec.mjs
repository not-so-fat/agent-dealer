// scripts/ci-visual/visual.spec.mjs
//
// Playwright spec for the CI `visual` job (NOT-312, NOT-383). Runs inside a
// scratch @playwright/test install (see .github/workflows/visual.yml), NOT from
// repo node_modules — the repo never depends on Playwright. width-check.mjs is
// copied next to this file so the width verdict is the unit-tested helper.
//
// Env:
//   CI_VISUAL_PLAN    absolute path to plan.json written by capture.mts
//   CI_VISUAL_OUT_DIR absolute directory for the PNGs
//   CI_VISUAL_LABEL   optional capture label ("head" or "baseline") for the summary
//   GITHUB_STEP_SUMMARY (optional, set by Actions) receives the image table
//
// Every listed route must render: an empty body or the app's NotFoundPage
// fails that route's test and therefore the job — a missing/typo'd route can
// never silently produce a blank screenshot. After the route's interaction
// steps run, the page must fit its viewport width (NOT-383 width assertion).
// Routes may also declare expectText/forbidText (NOT-1167): whitespace-
// normalized page-text checks that a capture actually shows the seeded state
// (e.g. the stale-base card offers "Sync base", never "Another repair
// round"). These run on the head capture only — the baseline capture runs
// the pre-change build, where the new copy necessarily does not exist yet,
// so asserting it there would fail every baseline leg for the wrong reason.
// expectControls is the same head-only idea for geometry: named buttons must
// be fully inside the viewport and hit-testable at their center. The
// document-width check below cannot see a control clipped by an inner
// scroll container (the admission-queue row at 375px: document scrollWidth
// stayed 375px while Remove rendered at x=382..429), so routes whose point
// is a row of controls name them.

import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { checkFitsViewport } from "./width-check.mjs";

const planPath = process.env.CI_VISUAL_PLAN ?? "";
const outDir = process.env.CI_VISUAL_OUT_DIR ?? "";
const label = process.env.CI_VISUAL_LABEL ?? "";
if (!planPath || !outDir) {
  throw new Error("visual.spec.mjs needs CI_VISUAL_PLAN and CI_VISUAL_OUT_DIR set");
}

const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
if (!Array.isArray(plan) || plan.length === 0) {
  throw new Error(`screenshot plan at ${planPath} is empty`);
}

test.setTimeout(90_000);

function locatorFor(page, step) {
  if (step.by === "testid") return page.getByTestId(step.value);
  if (step.by === "label") return page.getByLabel(step.value);
  if (step.by === "role") {
    return step.name ? page.getByRole(step.value, { name: step.name }) : page.getByRole(step.value);
  }
  throw new Error(`unknown step selector ${JSON.stringify(step.by)} (expected "role", "label", or "testid")`);
}

function describeStep(step) {
  const target = step.name ? `${step.by}:${step.value} "${step.name}"` : `${step.by}:${step.value}`;
  return `${step.action} ${target}`;
}

const captured = [];

for (const shot of plan) {
  test(`${shot.name} renders at ${shot.viewport}${shot.steps?.length ? " (with interaction)" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: shot.width, height: shot.height });
    await page.goto(shot.url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => ((document.body && document.body.innerText) || "").trim().length > 0,
      null,
      { timeout: 15_000 }
    );
    const text = await page.evaluate(() => (document.body && document.body.innerText) || "");
    // The SPA serves index.html for unknown paths, so a wrong route renders
    // the app's 404 page instead of an HTTP error — reject it explicitly.
    expect(text).not.toContain("That URL is not a destination in Agent Dealer.");
    for (const step of shot.steps ?? []) {
      const locator = locatorFor(page, step);
      if (step.action === "click") {
        await locator.click({ timeout: 15_000 });
      } else if (step.action === "waitFor") {
        await locator.waitFor({ state: "visible", timeout: 15_000 });
      } else {
        throw new Error(`unknown step action ${JSON.stringify(step.action)} (expected "click" or "waitFor")`);
      }
      console.log(`[steps] ${shot.filename}: ${describeStep(step)}`);
    }
    // NOT-1167 head-only text checks (see header): normalized textContent so
    // wrapped lines at 375px cannot split an expected sentence.
    if (label !== "baseline") {
      const pageText = (
        await page.evaluate(() => (document.body && document.body.textContent) || "")
      ).replace(/\s+/g, " ");
      for (const expected of shot.expectText ?? []) {
        expect(pageText, `${shot.filename} must show ${JSON.stringify(expected)}`).toContain(expected);
      }
      for (const forbidden of shot.forbidText ?? []) {
        expect(pageText, `${shot.filename} must not show ${JSON.stringify(forbidden)}`).not.toContain(forbidden);
      }
      // Head-only control geometry: each named button must exist, be fully
      // inside the viewport width, and be the hit target at its own center
      // (on screen *and* clickable — not clipped under a scroll container).
      for (const name of shot.expectControls ?? []) {
        const control = page.getByRole("button", { name, exact: true }).first();
        await control.scrollIntoViewIfNeeded({ timeout: 15_000 });
        const box = await control.boundingBox();
        expect(box, `${shot.filename}: control "${name}" must render`).not.toBeNull();
        expect(
          box.x >= 0 && box.x + box.width <= shot.width,
          `${shot.filename}: control "${name}" must fit viewport ${shot.width}px (got x=${Math.round(box.x)} right=${Math.round(box.x + box.width)})`
        ).toBe(true);
        const hitSelf = await control.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
        });
        expect(hitSelf, `${shot.filename}: control "${name}" must be clickable at its center`).toBe(true);
        console.log(`[controls] ${shot.filename}: "${name}" x=${Math.round(box.x)} right=${Math.round(box.x + box.width)} within ${shot.width}px`);
      }
    }
    // NOT-383 width assertion: after the steps run, the page must be no wider
    // than its viewport. Checked before the fullPage screenshot resizes anything.
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const verdict = checkFitsViewport({
      scrollWidth,
      viewportWidth: shot.width,
      route: shot.route,
      viewport: shot.viewport,
    });
    console.log(verdict.message);
    expect(verdict.ok, verdict.message).toBe(true);
    const out = path.join(outDir, shot.filename);
    await page.screenshot({ path: out, fullPage: true });
    expect(fs.existsSync(out)).toBe(true);
    captured.push(shot);
  });
}

test("summary links every image to its route, viewport, and steps", async () => {
  expect(captured.length).toBe(plan.length);
  for (const shot of plan) {
    const size = fs.statSync(path.join(outDir, shot.filename)).size;
    expect(size).toBeGreaterThan(0);
  }
  const heading = label ? `## UI screenshots (${label})` : "## UI screenshots";
  const lines = [
    heading,
    "",
    "| image | route | viewport | steps | text checks |",
    "| --- | --- | --- | --- | --- |",
    ...plan.map((shot) => {
      const steps = (shot.steps ?? []).map(describeStep).join("; ") || "—";
      const checks = [
        ...(shot.expectText ?? []).map((t) => `shows "${t}"`),
        ...(shot.forbidText ?? []).map((t) => `hides "${t}"`),
        ...((shot.expectControls ?? []).length ? [`controls on-screen: ${(shot.expectControls ?? []).join(", ")}`] : []),
      ].join("; ") || "—";
      return `| \`${shot.filename}\` | \`${shot.route}\` | ${shot.viewport} | ${steps} | ${checks} |`;
    }),
    "",
  ];
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) fs.appendFileSync(summaryFile, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
});
