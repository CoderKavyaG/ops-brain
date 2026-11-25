import path from "path";
import { StorageEngine } from "../storage/database.js";
import { composeProductionBackgroundServices } from "../services/production-background-engine.js";

async function main() {
  const args = process.argv.slice(2);
  const dbPath =
    process.env.OPS_BRAIN_DB_PATH ||
    path.join(process.cwd(), ".state", "ops-brain.sqlite");

  console.log("================================================================");
  console.log("   OPS BRAIN — AUTONOMOUS BACKGROUND PROCESSING & HEALTH CLI   ");
  console.log("================================================================");
  console.log(`[DATABASE] ${dbPath}`);

  const storage = new StorageEngine({ dbPath });
  const explicitMock = args.includes("--mock");
  if (!process.env.NOTION_API_KEY && !explicitMock && !args.includes("--help") && !args.includes("-h")) {
    console.error("[FATAL ERROR] NOTION_API_KEY is not set in the environment.");
    console.error("AUD-M4.2-206: Fail-closed invariant. Live adapters cannot start without API credentials.");
    console.error("To run Ops Brain with offline simulated adapters, pass the explicit '--mock' flag:");
    console.error("  npx tsx src/cli/ops-background.ts --mock <command>");
    process.exit(1);
  }
  const mockMode = explicitMock || !process.env.NOTION_API_KEY;
  if (mockMode) {
    console.log("[ADAPTERS] Explicit mock adapter mode active (--mock passed).");
  } else {
    console.log("[ADAPTERS] Live Notion read adapter configured (read-only safe).");
  }
  const services = composeProductionBackgroundServices({ storage, mockMode });
  const {
    jobRepo,
    sourceRepo,
    auditLedger,
    actionRepo,
    interactionRepo,
    actionExecutionService,
    sourcePoller,
    engine,
    healthService,
  } = services;

  if (args.includes("--status") || args.length === 0) {
    const report = healthService.getHealthReport();
    console.log(`\n--- SYSTEM HEALTH: [${report.overallStatus}] ---`);
    console.log(`Generated At: ${report.generatedAt}`);
    console.log("\nWORKERS:");
    console.log(`  Active Workers:       ${report.workerSummary.activeWorkers}`);
    console.log(`  Concurrency Capacity: ${report.workerSummary.concurrencyCapacity}`);
    console.log(`  Action Execution:     ${engine.hasActionExecutionConfigured() ? "Configured" : "Disabled"}`);

    console.log("\nQUEUE DEPTH:");
    console.log(`  Pending:     ${report.queueSummary.pendingJobs}`);
    console.log(`  Processing:  ${report.queueSummary.processingJobs}`);
    console.log(`  Completed:   ${report.queueSummary.completedJobs}`);
    console.log(`  Failed:      ${report.queueSummary.failedJobs}`);
    console.log(`  Dead Letter: ${report.queueSummary.deadLetterJobs}`);
    console.log(`  Stalled:     ${report.queueSummary.stalledJobs}`);

    console.log("\nMONITORED SOURCES:");
    console.log(`  Total:       ${report.sourceSummary.totalSources}`);
    console.log(`  Enabled:     ${report.sourceSummary.enabledSources}`);
    console.log(`  Healthy:     ${report.sourceSummary.healthySources}`);
    console.log(`  Degraded:    ${report.sourceSummary.degradedSources}`);
    console.log(`  Unavailable: ${report.sourceSummary.unavailableSources}`);

    if (report.recentFailures.length > 0) {
      console.log("\nRECENT FAILURES:");
      for (const f of report.recentFailures) {
        console.log(`  [${f.occurredAt}] Job ${f.jobId} (${f.jobType}): ${f.errorMessage ?? f.errorCode}`);
      }
    }
    return;
  }

  if (args.includes("--workers")) {
    const heartbeatCutoff = new Date(Date.now() - 300 * 1000).toISOString();
    const workers = jobRepo.getActiveWorkers(heartbeatCutoff);
    console.log(`\n--- ACTIVE BACKGROUND WORKERS (${workers.length}) ---`);
    if (workers.length === 0) {
      console.log("No active worker heartbeats detected in the last 5 minutes.");
    } else {
      for (const w of workers) {
        console.log(`\n[ID: ${w.id}] Status: ${w.status} | Limit: ${w.concurrencyLimit}`);
        console.log(`  Last Heartbeat: ${w.lastHeartbeatAt}`);
        console.log(`  Current Job:    ${w.currentJobId ?? "IDLE"}`);
      }
    }
    return;
  }

  if (args.includes("--jobs")) {
    const jobs = jobRepo.getJobs({ limit: 50 });
    console.log(`\n--- BACKGROUND JOBS (${jobs.length}) ---`);
    if (jobs.length === 0) {
      console.log("No background jobs found in database.");
    } else {
      for (const j of jobs) {
        console.log(
          `\n[ID: ${j.id}] ${j.jobType} | Status: ${j.status} | Priority: ${j.priority} | Attempts: ${j.attemptCount}/${j.maxAttempts}`
        );
        console.log(`  Run At:      ${j.runAt}`);
        console.log(`  Claimed By:  ${j.claimedBy ?? "UNCLAIMED"}`);
        if (j.lastErrorCode) {
          console.log(`  Last Error:  [${j.lastErrorCode}] ${JSON.stringify(j.lastErrorDetails)}`);
        }
      }
    }
    return;
  }

  const syncTaskIdx = args.indexOf("--sync-task");
  if (syncTaskIdx !== -1 && args[syncTaskIdx + 1]) {
    const pageId = args[syncTaskIdx + 1];
    console.log(`[SYNC] Reconciling external Notion task page: ${pageId}...`);
    const outcome = await services.taskReconciliationService.reconcilePage(pageId, { reevaluateRisks: true });
    console.log(`[SYNC] Applied: ${outcome.applied} | Changes: ${outcome.changesApplied.length}`);
    if (outcome.changesApplied.length > 0) {
      for (const c of outcome.changesApplied) {
        console.log(`  - Field '${c.field}': ${c.oldValue ?? "none"} -> ${c.newValue}`);
      }
    }
    if (outcome.conflict && outcome.conflict.hasConflict) {
      console.log(`[CONFLICT] Type: ${outcome.conflict.conflictType} | ${outcome.conflict.explanation}`);
    }
    return;
  }

  const inspectIdx = args.indexOf("--inspect");
  if (inspectIdx !== -1 && args[inspectIdx + 1]) {
    const jobId = args[inspectIdx + 1];
    const job = jobRepo.getJob(jobId);
    if (!job) {
      console.error(`Job not found: ${jobId}`);
      process.exit(1);
    }
    const runs = jobRepo.getJobRuns(jobId);
    console.log(`\n--- JOB DETAILS: ${job.id} ---`);
    console.log(JSON.stringify(job, null, 2));
    console.log(`\n--- RUN ATTEMPT HISTORY (${runs.length}) ---`);
    console.log(JSON.stringify(runs, null, 2));
    return;
  }

  if (args.includes("--sources")) {
    const sources = sourceRepo.getSources();
    console.log(`\n--- MONITORED SOURCES (${sources.length}) ---`);
    if (sources.length === 0) {
      console.log("No monitored sources registered in repository.");
    } else {
      for (const s of sources) {
        console.log(`\n[ID: ${s.id}] ${s.sourceName} (${s.sourceType}) | Health: ${s.healthStatus}`);
        console.log(`  Enabled:        ${s.isEnabled}`);
        console.log(`  Interval:       ${s.pollingIntervalSeconds}s (jitter: ${s.jitterSeconds}s)`);
        console.log(`  Last Attempt:   ${s.lastPollAttemptAt ?? "Never"}`);
        console.log(`  Last Success:   ${s.lastSuccessfulPollAt ?? "Never"}`);
        console.log(`  Failures:       ${s.consecutiveFailureCount}`);
        if (s.lastErrorMessage) {
          console.log(`  Error:          ${s.lastErrorMessage}`);
        }
      }
    }
    return;
  }

  const pollIdx = args.indexOf("--poll");
  if (pollIdx !== -1) {
    const targetSourceId = args[pollIdx + 1];
    if (targetSourceId) {
      console.log(`[POLLER] Triggering manual poll for source: ${targetSourceId}...`);
      const res = await sourcePoller.pollSource(targetSourceId, { force: true });
      console.log(
        `[POLLER] Polled: ${res.polled} | Discovered: ${res.discoveredCount} | Enqueued: ${res.enqueuedCount}`
      );
      if (res.error) console.error(`[ERROR] ${res.error}`);
    } else {
      console.log("[POLLER] Polling all enabled sources...");
      const res = await sourcePoller.pollAllSources();
      console.log(
        `[POLLER] Sources: ${res.totalSources} | Discovered: ${res.totalDiscovered} | Enqueued: ${res.totalEnqueued}`
      );
    }
    return;
  }

  const retryIdx = args.indexOf("--retry");
  if (retryIdx !== -1 && args[retryIdx + 1]) {
    const jobId = args[retryIdx + 1];
    const ok = jobRepo.retryJob(jobId);
    if (ok) {
      console.log(`[SUCCESS] Job ${jobId} resurrected to PENDING status.`);
    } else {
      console.error(`[ERROR] Job ${jobId} could not be retried (not in FAILED or DEAD_LETTER status).`);
    }
    return;
  }

  if (args.includes("--recover")) {
    console.log("[RECOVERY] Executing crash recovery for stale processing jobs...");
    const outcome = engine.recoverStaleJobs();
    console.log(`[RECOVERY] Recovered to PENDING: ${outcome.recoveredCount} | Moved to DEAD_LETTER: ${outcome.deadLetterCount}`);
    return;
  }

  const enableIdx = args.indexOf("--enable-source");
  if (enableIdx !== -1 && args[enableIdx + 1]) {
    const sId = args[enableIdx + 1];
    const ok = sourceRepo.setSourceEnabled(sId, true);
    console.log(ok ? `[SUCCESS] Source ${sId} enabled.` : `[ERROR] Source ${sId} not found.`);
    return;
  }

  const disableIdx = args.indexOf("--disable-source");
  if (disableIdx !== -1 && args[disableIdx + 1]) {
    const sId = args[disableIdx + 1];
    const ok = sourceRepo.setSourceEnabled(sId, false);
    console.log(ok ? `[SUCCESS] Source ${sId} disabled.` : `[ERROR] Source ${sId} not found.`);
    return;
  }

  const deleteIdx = args.indexOf("--delete-source");
  if (deleteIdx !== -1 && args[deleteIdx + 1]) {
    const sId = args[deleteIdx + 1];
    const ok = sourceRepo.deleteSource(sId);
    console.log(ok ? `[SUCCESS] Source ${sId} deleted.` : `[ERROR] Source ${sId} not found.`);
    return;
  }

  const addIdx = args.indexOf("--add-source");
  if (addIdx !== -1 && args[addIdx + 1]) {
    const sId = args[addIdx + 1];
    const name = args[addIdx + 2] ?? sId;
    const type = (args[addIdx + 3] ?? "NOTION_DATABASE") as any;
    const interval = Number(args[addIdx + 4] ?? 60);
    const created = sourceRepo.registerSource({
      id: sId,
      sourceName: name,
      sourceType: type,
      pollingIntervalSeconds: interval,
      sourceConfig: {},
    });
    console.log(`[SUCCESS] Registered monitored source: ${created.id} (${created.sourceName})`);
    return;
  }

  if (args.includes("--start") || args.includes("--daemon")) {
    console.log("[DAEMON] Starting autonomous background engine...");
    engine.start(2000);
    console.log(`[DAEMON] Background engine running under worker ID: ${engine.getWorkerId()}`);
    console.log(`[DAEMON] Action Execution Handler: ${engine.hasHandler("ACTION_EXECUTION") ? "Registered" : "Missing"}`);
    console.log(`[DAEMON] Action Execution State:   ${engine.hasActionExecutionConfigured() ? "Configured" : "Incomplete"}`);
    console.log("[DAEMON] Press Ctrl+C to stop.");

    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      console.log("\n[DAEMON] Graceful shutdown initiated...");
      await engine.stop(5000);
      storage.close();
      console.log("[DAEMON] Engine stopped cleanly.");
      process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    // Keep process alive indefinitely
    await new Promise(() => {});
    return;
  }

  // Help text
  console.log("\nUSAGE:");
  console.log("  npm run ops:background -- --status");
  console.log("  npm run ops:background -- --start           (Run autonomous daemon)");
  console.log("  npm run ops:background -- --workers");
  console.log("  npm run ops:background -- --jobs");
  console.log("  npm run ops:background -- --inspect <jobId>");
  console.log("  npm run ops:background -- --sources");
  console.log("  npm run ops:background -- --add-source <id> [name] [type] [interval]");
  console.log("  npm run ops:background -- --enable-source <id>");
  console.log("  npm run ops:background -- --disable-source <id>");
  console.log("  npm run ops:background -- --poll [sourceId]");
  console.log("  npm run ops:background -- --retry <jobId>");
  console.log("  npm run ops:background -- --recover");
}

main().catch((err) => {
  console.error("CLI Execution failed:", err);
  process.exit(1);
});
