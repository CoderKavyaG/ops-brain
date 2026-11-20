import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { goldBenchmarkDataset } from "../../src/benchmark/dataset.js";
import { runMeetingPipeline } from "../../src/pipeline/pipeline-orchestrator.js";
import { evaluateExample } from "../../src/benchmark/evaluator.js";
import type { RawExtractionResult } from "../../src/contracts/index.js";

describe("Milestone 6.3: Offline Pipeline Re-evaluation on Recorded Raw Model Outputs", () => {
  it("verifies boundary corrections on recorded outputs without network calls", async () => {
    const artifactsDir = path.join(
      process.cwd(),
      "artifacts",
      "benchmark",
      "latest"
    );
    if (!fs.existsSync(artifactsDir)) {
      return; // Skip if artifacts not present
    }

    let tp = 0;
    let ownerCor = 0;
    let dateCor = 0;
    let projCor = 0;
    let depMatched = 0;
    let depExpected = 0;
    let depExtracted = 0;
    const errors: Array<{ id: string; errs: unknown[] }> = [];

    for (const ex of goldBenchmarkDataset.examples) {
      const rawPath = path.join(artifactsDir, `raw-${ex.id}.json`);
      if (!fs.existsSync(rawPath)) continue;

      const rawContent = JSON.parse(fs.readFileSync(rawPath, "utf-8")) as {
        parsedResult: RawExtractionResult;
      };

      const pipelineResult = await runMeetingPipeline({
        meeting: ex.meeting,
        teamDirectory: ex.teamDirectory,
        projectDirectory: ex.projectDirectory,
        extractor: { extract: () => rawContent.parsedResult },
        allowUnassignedMilestones: true,
        nowIso: "2026-11-20T01:07:47.643Z",
      });

      const res = evaluateExample(ex, pipelineResult.proposals);
      tp += res.truePositives;
      ownerCor += res.ownerCorrect;
      dateCor += res.dateCorrect;
      projCor += res.projectCorrect;
      depMatched += res.matchedDepsCount;
      depExpected += res.expectedDepsCount;
      depExtracted += res.extractedDepsCount;

      if (res.exampleResult.errors.length > 0) {
        errors.push({ id: ex.id, errs: res.exampleResult.errors });
      }
    }

    console.log("\n--- OFFLINE RE-EVALUATION WITH MILESTONE 6.3 CORRECTIONS ---");
    console.log(`Matched Tasks (TP): ${tp} / 20`);
    console.log(`Owner Accuracy: ${((ownerCor / tp) * 100).toFixed(1)}% (${ownerCor}/${tp})`);
    console.log(`Date Accuracy: ${((dateCor / tp) * 100).toFixed(1)}% (${dateCor}/${tp})`);
    console.log(`Project Accuracy: ${((projCor / tp) * 100).toFixed(1)}% (${projCor}/${tp})`);
    console.log(
      `Dependency Recall: ${((depMatched / depExpected) * 100).toFixed(1)}% (${depMatched}/${depExpected})`
    );
    console.log(
      `Dependency Precision: ${((depMatched / depExtracted) * 100).toFixed(1)}% (${depMatched}/${depExtracted})`
    );
    console.log(`Remaining Errors (${errors.length} examples):`);
    for (const e of errors) {
      console.log(` - [${e.id}]:`, JSON.stringify(e.errs));
    }
    console.log("-----------------------------------------------------------\n");

    expect(tp).toBe(20);
    expect(dateCor / tp).toBe(1.0); // 100% Date Accuracy now that "by " is normalized!
    expect(ownerCor / tp).toBe(1.0); // 100% Owner Accuracy now that "Team" is classified as UNASSIGNED!
  });
});
