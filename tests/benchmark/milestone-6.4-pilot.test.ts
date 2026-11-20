import { describe, it, expect } from "vitest";
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {
    // Ignore if missing
  }
}
import * as path from "node:path";
import { executeLiveBenchmark } from "../../src/benchmark/runner.js";
import { OpenRouterExtractionAdapter } from "../../src/pipeline/openrouter-adapter.js";

describe("Milestone 6.4 Targeted Live Regression Pilot", () => {
  it.runIf(process.env.RUN_PILOT_6_4 === "true")(
    "executes targeted 3-example pilot (EX-15, EX-06, EX-19) against baidu/ernie-5.5-flash-preview:free",
    async () => {
      const adapter = new OpenRouterExtractionAdapter({
        maxRetries: 0,
      });

      const pilotDir = path.join(
        process.cwd(),
        "artifacts",
        "benchmark",
        "milestone-6.4"
      );

      const summary = await executeLiveBenchmark({
        adapter,
        exampleIds: ["EX-15", "EX-06", "EX-19"],
        outputDir: pilotDir,
        delayMs: 6000,
      });

      expect(summary.totalExamples).toBe(3);
      console.log("\n=======================================================");
      console.log("MILESTONE 6.4 TARGETED REGRESSION PILOT SUMMARY");
      console.log("=======================================================");
      console.log(`Model: ${adapter.getModel()}`);
      console.log(`Successful Extractions: ${summary.successfulExtractions}`);
      console.log(`Failed Extractions: ${summary.failedExtractions}`);
      console.log(
        `Task Precision: ${(summary.report.overallMetrics.precision * 100).toFixed(1)}%`
      );
      console.log(
        `Task Recall: ${(summary.report.overallMetrics.recall * 100).toFixed(1)}%`
      );
      console.log(
        `Owner Accuracy: ${(summary.report.overallMetrics.ownerAccuracy * 100).toFixed(1)}%`
      );
      console.log(
        `Date Accuracy: ${(summary.report.overallMetrics.dateAccuracy * 100).toFixed(1)}%`
      );
      console.log(
        `Project Accuracy: ${(summary.report.overallMetrics.projectAccuracy * 100).toFixed(1)}%`
      );
      console.log(
        `Dependency Precision: ${(summary.report.overallMetrics.dependencyPrecision * 100).toFixed(1)}%`
      );
      console.log(
        `Dependency Recall: ${(summary.report.overallMetrics.dependencyRecall * 100).toFixed(1)}%`
      );
      console.log("=======================================================\n");
    },
    120000
  );
});
