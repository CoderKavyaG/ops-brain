import { describe, it, expect } from "vitest";
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {
    // Ignore if missing
  }
}
import { executeLiveBenchmark } from "../../src/benchmark/runner.js";
import { OpenRouterExtractionAdapter } from "../../src/pipeline/openrouter-adapter.js";

describe("Live OpenRouter Benchmark Execution", () => {
  it.runIf(process.env.RUN_LIVE_BENCHMARK === "true")(
    "executes 21-example gold benchmark against configured OpenRouter model",
    async () => {
      const adapter = new OpenRouterExtractionAdapter({
        maxRetries: 0,
      });

      const summary = await executeLiveBenchmark({
        adapter,
        outputDir: process.env.BENCHMARK_OUTPUT_DIR,
        delayMs: 6000, // 6-second delay between sequential calls to prevent burst rate limits
      });

      expect(summary.totalExamples).toBe(21);
      expect(summary.report).toBeDefined();
      expect(summary.report.perExampleResults).toHaveLength(21);
      expect(summary.report.overallMetrics).toBeDefined();

      console.log("\n=======================================================");
      console.log("BENCHMARK EXECUTION SUMMARY");
      console.log("=======================================================");
      console.log(`Model: ${adapter.getModel()}`);
      console.log(`Total Examples: ${summary.totalExamples}`);
      console.log(`Successful Extractions: ${summary.successfulExtractions}`);
      console.log(`Failed Extractions: ${summary.failedExtractions}`);
      console.log(`Task Precision: ${(summary.report.overallMetrics.precision * 100).toFixed(1)}%`);
      console.log(`Task Recall: ${(summary.report.overallMetrics.recall * 100).toFixed(1)}%`);
      console.log(`Task F1: ${(summary.report.overallMetrics.f1 * 100).toFixed(1)}%`);
      console.log(`Owner Accuracy: ${(summary.report.overallMetrics.ownerAccuracy * 100).toFixed(1)}%`);
      console.log(`Owner Coverage: ${(summary.report.overallMetrics.ownerCoverage * 100).toFixed(1)}%`);
      console.log(`Date Accuracy: ${(summary.report.overallMetrics.dateAccuracy * 100).toFixed(1)}%`);
      console.log(`Date Coverage: ${(summary.report.overallMetrics.dateCoverage * 100).toFixed(1)}%`);
      console.log(`Dependency Precision: ${(summary.report.overallMetrics.dependencyPrecision * 100).toFixed(1)}%`);
      console.log(`Dependency Recall: ${(summary.report.overallMetrics.dependencyRecall * 100).toFixed(1)}%`);
      console.log(`Evidence Provenance Rate: ${(summary.report.overallMetrics.evidenceProvenanceRate * 100).toFixed(1)}%`);
      console.log(`False Commitment Rate: ${(summary.report.overallMetrics.falseCommitmentRate * 100).toFixed(1)}%`);
      console.log(`Failures: ${summary.failures.length}`);
      console.log("=======================================================\n");
    },
    300000 // 5-minute timeout for live benchmark across 21 examples with 6s pacing
  );
});
