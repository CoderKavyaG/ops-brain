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

describe("Live OpenRouter 3-Example Pilot Evaluation", () => {
  it.runIf(process.env.RUN_PILOT_BENCHMARK === "true")(
    "executes 3 representative benchmark examples against baidu/ernie-5.5-flash-preview:free",
    async () => {
      const adapter = new OpenRouterExtractionAdapter({
        maxRetries: 0,
      });

      const pilotDir = path.join(
        process.cwd(),
        "artifacts",
        "benchmark",
        "pilot-ernie-5.5-flash"
      );

      const summary = await executeLiveBenchmark({
        adapter,
        exampleIds: ["EX-16", "EX-04", "EX-06"],
        outputDir: pilotDir,
        delayMs: 6000, // Safe delay to protect free quota and avoid upstream provider burst limits
      });

      expect(summary.totalExamples).toBe(3);
      console.log("\n=======================================================");
      console.log("3-EXAMPLE PILOT BENCHMARK SUMMARY (Ernie 5.5 Flash)");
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
      console.log(`Task F1: ${(summary.report.overallMetrics.f1 * 100).toFixed(1)}%`);
      console.log(
        `Owner Accuracy: ${(summary.report.overallMetrics.ownerAccuracy * 100).toFixed(1)}%`
      );
      console.log(
        `Date Accuracy: ${(summary.report.overallMetrics.dateAccuracy * 100).toFixed(1)}%`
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
