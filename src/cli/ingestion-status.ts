#!/usr/bin/env node
/**
 * Ops Brain — Durable Ingestion Registry Status CLI
 *
 * Inspects meeting ingestion records, status, revisions, content hashes, and concurrency state.
 */

import path from "path";
import fs from "fs";
import { createStorageEngine } from "../storage/database.js";
import { IngestionRegistry } from "../storage/ingestion-registry.js";

async function main() {
  const meetingIdArg = process.argv[2];
  const dbArg = process.argv[3] ?? ".state/ops-brain.sqlite";
  const dbPath =
    dbArg === ":memory:"
      ? ":memory:"
      : path.isAbsolute(dbArg)
      ? dbArg
      : path.resolve(process.cwd(), dbArg);

  console.log(`\n================================================================`);
  console.log(`       OPS BRAIN — DURABLE INGESTION REGISTRY STATUS`);
  console.log(`================================================================\n`);
  console.log(`[TARGET DATABASE] ${dbPath}`);

  if (dbArg !== ":memory:" && !fs.existsSync(dbPath)) {
    console.log(`[INFO] Database file does not exist at '${dbPath}'. No records registered.`);
    process.exit(0);
  }

  const engine = createStorageEngine({ dbPath });
  const registry = new IngestionRegistry(engine);

  try {
    if (meetingIdArg && meetingIdArg !== "--all") {
      const ingestion = registry.getMeetingIngestion(meetingIdArg);
      if (!ingestion) {
        console.log(`[STATUS] Meeting '${meetingIdArg}' is NOT registered in the ingestion registry.`);
        process.exit(0);
      }

      console.log(`[MEETING ID]       ${ingestion.meetingId}`);
      console.log(`[STATUS]           ${ingestion.status}`);
      console.log(`[REVISION]         v${ingestion.version} (source version: v${ingestion.sourceVersion})`);
      console.log(`[CONTENT HASH]     ${ingestion.contentHash}`);
      console.log(`[ATTEMPT COUNT]    ${ingestion.attemptCount} / ${ingestion.maxAttempts}`);
      console.log(`[FIRST SEEN]       ${ingestion.firstSeenAt}`);
      console.log(`[LAST OBSERVED]    ${ingestion.lastObservedAt}`);
      console.log(`[LAST PROCESSED]   ${ingestion.lastProcessedAt ?? "N/A"}`);
      if (ingestion.errorCode) {
        console.log(`[ERROR CODE]       ${ingestion.errorCode}`);
      }

      const revisions = registry.getMeetingRevisions(meetingIdArg);
      console.log(`\n--- REVISION HISTORY (${revisions.length} revisions) ---`);
      for (const rev of revisions) {
        console.log(
          ` - Revision v${rev.revision}: ${rev.status} [hash: ${rev.contentHash.slice(0, 10)}...] proposals: [${rev.proposalIds.join(", ")}] at ${rev.createdAt}`
        );
      }
    } else {
      const all = registry.getAllIngestions(50);
      console.log(`[TOTAL REGISTERED MEETINGS] ${all.length}\n`);
      for (const ing of all) {
        console.log(
          ` - [${ing.status}] ${ing.meetingId} -> v${ing.version} [hash: ${ing.contentHash.slice(0, 10)}...] last observed: ${ing.lastObservedAt}`
        );
      }
    }
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error("Ingestion status inspection failed:", err);
  process.exit(1);
});
