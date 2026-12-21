import {
  formatEnvStartupLine,
  loadAgentDealerEnv,
} from "./config/load-env.js";
import {
  API_AUTH_REDACT_PATHS,
  assertBindingAuthorized,
  isLoopbackHost,
  registerRemoteAuth,
  resolveApiToken,
  resolveListenHost,
} from "./config/remote-auth.js";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { enrichPathForCliTools } from "./cli-env.js";
import { migrate } from "./db/index.js";
import { writeServerPidFile, removeServerPidFile } from "./server-liveness.js";
import { registerRoutes } from "./routes/index.js";
import { registerIssueRoutes } from "./routes/issues.js";
import { registerQueueRoutes } from "./routes/queue.js";
import { registerHumanActionRoutes } from "./routes/human-actions.js";
import { registerExecutionAnalysisRoutes } from "./routes/execution-analysis.js";
import { registerExecutionReportRoutes } from "./routes/execution-report.js";
import { registerRepositoryMappingsRoutes } from "./routes/repository-mappings.js";
import { rejectLegacyStartupWorkers, reconcileInFlightIssues, recoverCoordinator } from "./coordinator/recovery.js";
import { startCoordinatorLoop } from "./coordinator/worker-loop.js";
import { startLinearUsageSummary } from "./adapters/linear-graphql.js";
import { registerEffectHandler } from "./coordinator/effect-registry.js";
import { runDeveloperEffect } from "./coordinator/developer-effect.js";
import { runReviewerEffect } from "./coordinator/reviewer-effect.js";
import { registerStaticUi } from "./static-ui.js";
import {
  recoverPendingDeckJobGrantRevocations,
  startDeckJobGrantRevocationRecoveryLoop,
} from "./adapters/agent-deck-grant.js";
import { cleanupOrphanedWorkerMcpConfig } from "./paths.js";
import { getWorkerSession } from "./repository/worker-sessions.js";
import { sweepSessionScratchDirs } from "./session-scratch.js";
import { registerHostAwakeShutdownCleanup } from "./power/host-awake-lifecycle.js";
import { ensureSleepTimerCheckedAtStartup } from "./power/sleep-timer.js";
import net from "node:net";

const { mode, envFile } = loadAgentDealerEnv();
console.log(formatEnvStartupLine(mode, envFile));

const port = Number(process.env.PORT ?? 2221);
// NOT-1307: loopback by default; a non-loopback bind needs AGENT_DEALER_API_TOKEN.
const host = resolveListenHost();
const apiToken = resolveApiToken();

// Hosts that publish AAAA records but have no usable IPv6 route make Node's
// happy-eyeballs burn its whole connect budget on unreachable addresses, so
// outbound fetch (Linear GraphQL) fails with UND_ERR_CONNECT_TIMEOUT.
net.setDefaultAutoSelectFamily(false);

async function main(): Promise<void> {
  // NOT-1307: fail before any startup side effect (and long before listen)
  // when a non-loopback bind has no credential configured.
  assertBindingAuthorized(host, apiToken);

  enrichPathForCliTools();

  // Written before migrate() touches the database, and independent of how this process
  // was launched — see server-liveness.ts for why this exists alongside the CLI's own
  // run.json. Cleaned up on a normal shutdown; a stale file from a crash is harmless since
  // every reader checks the pid is actually alive, not just that the file exists.
  //
  // A false return means a different, still-alive process already owns this
  // AGENT_DEALER_HOME — this must be fatal, not merely logged: a server that continued
  // unmonitored (e.g. on a different port than the owner, so app.listen() below would
  // have succeeded) would run invisibly to isServiceRunning()/the migration guard, and to
  // the owner's own eventual shutdown, which only ever removes a marker it still owns —
  // so a second, unclaimed server surviving past the first one's clean exit would leave
  // nothing recording that it is still running against this same database.
  if (!writeServerPidFile(port)) {
    console.error(
      "[startup] another live process already owns this AGENT_DEALER_HOME's liveness marker — refusing to start. " +
        "Stop it first, or point AGENT_DEALER_HOME at a different directory."
    );
    process.exit(1);
  }
  // NOT-270: the server-owned Muse capacity host (`muse serve` child) must
  // be released on shutdown — it is spawned with piped stdio, is not
  // detached, and must not be assumed to exit on stdin EOF. Every handler
  // below shuts it down before exiting so no host process leaks.
  const shutdownCapacityHosts = async (): Promise<void> => {
    try {
      const { shutdownMuseCapacityHost } = await import("./capacity/muse-host.js");
      await shutdownMuseCapacityHost();
    } catch {
      // Best-effort: shutdown must never block process exit.
    }
  };
  // NOT-369: drop any idle-sleep assertion so a clean exit does not leave caffeinate behind.
  // (caffeinate -w also dies if this process dies uncleanly.)
  // Registered via the lifecycle seam so tests can emit SIGINT/SIGTERM/exit on a fake process.
  registerHostAwakeShutdownCleanup(process);
  process.on("SIGINT", () => {
    removeServerPidFile();
    void shutdownCapacityHosts().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    removeServerPidFile();
    void shutdownCapacityHosts().finally(() => process.exit(0));
  });
  process.on("exit", () => {
    removeServerPidFile();
  });

  migrate();
  // NOT-1337: retry revocations Deck never acknowledged before a restart —
  // by persisted grant id alone, respecting each row's persisted bounded-
  // backoff instant (no force: repeated restarts must not defeat the
  // schedule), then on a bounded-backoff loop. Counts only in the log
  // line; a storage failure is reported distinctly from authority
  // outcomes and never aborts boot.
  try {
    const grantRevocations = await recoverPendingDeckJobGrantRevocations();
    if (grantRevocations.revoked.length || grantRevocations.pending.length) {
      console.warn(
        `[startup] deck job-grant revocation recovery: revoked ${grantRevocations.revoked.length}, pending ${grantRevocations.pending.length}`
      );
    }
  } catch (err) {
    console.error(
      `[startup] deck job-grant revocation recovery failed: ${err instanceof Error ? err.message : "unknown error"}`
    );
  }
  startDeckJobGrantRevocationRecoveryLoop();
  cleanupOrphanedWorkerMcpConfig();
  // NOT-728: crash orphans of per-session scratch roots (`completeSession` removes
  // its own on every clean terminal transition; this only sees unclean exits).
  // Runs after migrate() — the sweep reads session status from the database.
  const scratchSweep = sweepSessionScratchDirs({ getSession: (id) => getWorkerSession(id) });
  if (scratchSweep.removed.length > 0) {
    console.log(
      `[startup] session scratch sweep: removed ${scratchSweep.removed.length}, kept ${scratchSweep.skipped.length}`
    );
  }

  // NOT-369: one-time AC sleep-timer advice (never changes settings; never sudo).
  const sleepNotice = ensureSleepTimerCheckedAtStartup();
  if (sleepNotice) {
    console.warn(`[startup] ${sleepNotice.message}`);
  }

  // NOT-1307: never let a presented Bearer token reach the request logs.
  const app = Fastify({ logger: { redact: [...API_AUTH_REDACT_PATHS] } });
  await app.register(cors, { origin: true });
  await registerRemoteAuth(app, { token: apiToken });
  await registerRoutes(app);
  await registerIssueRoutes(app);
  await registerQueueRoutes(app);
  await registerHumanActionRoutes(app);
  await registerExecutionAnalysisRoutes(app);
  await registerExecutionReportRoutes(app);
  await registerRepositoryMappingsRoutes(app);

  const uiDist = await registerStaticUi(app);

  // Without this, getEffectHandler() falls back to the always-session_failed placeholders
  // (effect-registry.ts) and every started issue would burn its infra retries and
  // escalate without ever launching an agent, creating a worktree, or opening a PR.
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx));
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx));

  // NOT-1315: drained migration — reject active legacy local attempts visibly.
  rejectLegacyStartupWorkers();
  const coordinatorRecovery = await recoverCoordinator();
  if (
    coordinatorRecovery.reclaimed.length ||
    coordinatorRecovery.republished.length ||
    coordinatorRecovery.deadLettered.length ||
    coordinatorRecovery.deferredForCap.length ||
    coordinatorRecovery.autoMergesFinalized.length
  ) {
    console.warn(
      `[startup] coordinator recovery: reclaimed ${coordinatorRecovery.reclaimed.length}, republished ${coordinatorRecovery.republished.length}, dead-lettered ${coordinatorRecovery.deadLettered.length}, deferred for cap ${coordinatorRecovery.deferredForCap.length}, auto-merges finalized ${coordinatorRecovery.autoMergesFinalized.length}`
    );
  }
  // NOT-779: after lease recovery and before the loop can claim anything, reconcile
  // every non-terminal issue against worker liveness and its PR on GitHub, so each one
  // is left on a live worker, a durable next step, an intentional wait, or a visible
  // human action — never silently stranded, never re-published as a duplicate.
  const reconciled = await reconcileInFlightIssues();
  const tally = new Map<string, number>();
  for (const entry of reconciled) tally.set(entry.verdict, (tally.get(entry.verdict) ?? 0) + 1);
  if (reconciled.length) {
    console.warn(
      `[startup] in-flight reconciliation: ${[...tally].map(([verdict, n]) => `${verdict} ${n}`).join(", ")}`
    );
  }
  startCoordinatorLoop();
  startLinearUsageSummary();

  await app.listen({ port, host });
  const displayHost =
    host === "0.0.0.0" || host === "::"
      ? "127.0.0.1"
      : host.includes(":") && !host.startsWith("[")
        ? `[${host}]`
        : host;
  const base = `http://${displayHost}:${port}`;
  console.log(`agent-dealer API ${base}`);
  if (uiDist) {
    console.log(`agent-dealer dashboard ${base}`);
  }
  if (!isLoopbackHost(host)) {
    console.log("[startup] non-loopback bind: /api requires Authorization: Bearer <AGENT_DEALER_API_TOKEN>");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
