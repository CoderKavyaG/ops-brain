#!/usr/bin/env node
/**
 * Ops Brain — Audit Ledger Integrity Verifier CLI
 *
 * Verifies the integrity of the persistent SQLite audit ledger:
 *  - Validates cryptographic SHA-256 hash chaining (previous_event_hash -> event_hash)
 *  - Detects tampered, modified, or forged event records
 *  - Identifies duplicate event IDs
 *  - Verifies lifecycle state transition sequences per proposal
 *  - Confirms state agreement between task_proposals and audit_events
 */

import path from "path";
import fs from "fs";
import { createStorageEngine } from "../storage/database.js";
import { AuditLedger } from "../storage/audit-ledger.js";

async function main() {
  const dbArg = process.argv[2] ?? ".state/ops-brain.sqlite";
  const dbPath =
    dbArg === ":memory:"
      ? ":memory:"
      : path.isAbsolute(dbArg)
      ? dbArg
      : path.resolve(process.cwd(), dbArg);

  console.log(`\n================================================================`);
  console.log(`       OPS BRAIN — AUDIT LEDGER INTEGRITY VERIFIER`);
  console.log(`================================================================\n`);
  console.log(`[TARGET DATABASE] ${dbPath}`);

  if (dbArg !== ":memory:" && !fs.existsSync(dbPath)) {
    console.log(`[INFO] Database file does not exist at '${dbPath}'. No records to verify.`);
    process.exit(0);
  }

  const engine = createStorageEngine({ dbPath });
  const ledger = new AuditLedger(engine);

  try {
    const result = ledger.verifyLedgerIntegrity();

    console.log(`[TOTAL AUDIT EVENTS] ${result.totalEvents}`);
    console.log(`[ENTITIES TRACKED]   ${result.entitiesChecked}`);
    console.log(`[CHAIN INTEGRITY]    ${result.chainBreaks.length === 0 ? "✓ VALID" : "✗ BROKEN"}`);
    console.log(`[TAMPER CHECKS]     ${result.tamperedEvents.length === 0 ? "✓ PASSED" : "✗ TAMPERING DETECTED"}`);
    console.log(`[SEQUENCE CHECKS]   ${result.sequenceErrors.length === 0 ? "✓ VALID" : "✗ SEQUENCE ERRORS"}`);
    console.log(`[STATE AGREEMENT]   ${result.stateDiscrepancies.length === 0 ? "✓ CONSISTENT" : "✗ DISCREPANCIES"}`);
    console.log(`[OVERALL STATUS]    ${result.isValid ? "✓ INTEGRITY VERIFIED (PASS)" : "✗ INTEGRITY FAILED"}\n`);

    if (!result.isValid) {
      console.error("DIAGNOSTIC ERRORS DETECTED:");
      for (const err of result.errors) {
        console.error(` - ${err}`);
      }
      process.exit(1);
    }
  } finally {
    engine.close();
  }
}

main().catch((err) => {
  console.error("Audit verification failed with unhandled error:", err);
  process.exit(1);
});
