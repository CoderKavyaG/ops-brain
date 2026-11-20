import * as fs from "node:fs";
import * as path from "node:path";
import { goldBenchmarkDataset } from "./dataset.js";
import { evaluateExample, computeMetrics, type AggregateEvaluationStats } from "./evaluator.js";
import { runMeetingPipeline } from "../pipeline/pipeline-orchestrator.js";
import {
  OpenRouterExtractionAdapter,
  OpenRouterBaseError,
  OpenRouterRateLimitError,
} from "../pipeline/openrouter-adapter.js";
import type { IExtractionAdapter } from "../pipeline/types.js";
import type {
  BenchmarkReport,
  BenchmarkExampleResult,
  BenchmarkErrorType,
  BenchmarkMetrics,
  RawExtractionResult,
} from "../index.js";

export interface LiveBenchmarkRunOptions {
  adapter?: IExtractionAdapter;
  outputDir?: string;
  delayMs?: number;
  maxRetries?: number;
  exampleIds?: string[];
}

export interface ExampleFailureRecord {
  exampleId: string;
  category: string;
  message: string;
  rawSnippet?: string;
}

export interface LiveBenchmarkExecutionSummary {
  report: BenchmarkReport;
  artifactsDir: string;
  totalExamples: number;
  successfulExtractions: number;
  failedExtractions: number;
  failures: ExampleFailureRecord[];
}

function createEmptyStats(): AggregateEvaluationStats {
  return {
    totalExpected: 0,
    totalExtracted: 0,
    tp: 0,
    fp: 0,
    fn: 0,
    ownerCorrect: 0,
    ownerCovered: 0,
    dateCorrect: 0,
    dateCovered: 0,
    projectCorrect: 0,
    projectCovered: 0,
    expectedUnassignedOwnerCount: 0,
    unsupportedOwnerCount: 0,
    expectedUnsetDateCount: 0,
    unsupportedDateCount: 0,
    evidenceCorrect: 0,
    ambiguityCorrect: 0,
    correctlyFlaggedAmbiguityCount: 0,
    missedAmbiguityCount: 0,
    incorrectlyFlaggedAmbiguityCount: 0,
    expectedDeps: 0,
    extractedDeps: 0,
    matchedDeps: 0,
  };
}

/**
 * Runs the gold benchmark against a live adapter (e.g. OpenRouter),
 * recording artifacts and producing reproducible audit reports.
 */
export async function executeLiveBenchmark(
  options?: LiveBenchmarkRunOptions
): Promise<LiveBenchmarkExecutionSummary> {
  const adapter = options?.adapter ?? new OpenRouterExtractionAdapter();
  const outputDir =
    options?.outputDir ??
    path.join(process.cwd(), "artifacts", "benchmark", "latest");
  const delayMs = options?.delayMs ?? 1500;

  // Create artifacts directory
  fs.mkdirSync(outputDir, { recursive: true });

  const dataset = goldBenchmarkDataset;
  const evaluationTimestamp = new Date().toISOString();
  const adapterName =
    adapter instanceof OpenRouterExtractionAdapter
      ? `OpenRouter (${adapter.getModel()})`
      : "ExtractionAdapter";

  const perExampleResults: BenchmarkExampleResult[] = [];
  const failures: ExampleFailureRecord[] = [];
  const errorCounts: Record<BenchmarkErrorType, number> = {
    MISSED_COMMITMENT: 0,
    FALSE_COMMITMENT: 0,
    WRONG_OWNER: 0,
    UNSUPPORTED_OWNER: 0,
    WRONG_DATE: 0,
    UNSUPPORTED_DATE: 0,
    WRONG_PROJECT: 0,
    MISSED_DEPENDENCY: 0,
    FALSE_DEPENDENCY: 0,
    AMBIGUOUS_REFERENCE_NOT_FLAGGED: 0,
    EVIDENCE_NOT_FOUND: 0,
    NEGATION_MISINTERPRETED: 0,
    CONDITIONAL_COMMITMENT_MISINTERPRETED: 0,
  };

  const globalStats = createEmptyStats();
  const categoryStats = new Map<string, AggregateEvaluationStats>();

  let successfulExtractions = 0;
  let failedExtractions = 0;

  const examplesToRun = options?.exampleIds
    ? dataset.examples.filter((ex) => options.exampleIds?.includes(ex.id))
    : dataset.examples;

  for (let idx = 0; idx < examplesToRun.length; idx++) {
    const example = examplesToRun[idx];
    let rawResult: RawExtractionResult = { tasks: [] };
    let rawContent: string | null = null;
    let failureRecord: ExampleFailureRecord | null = null;

    try {
      rawResult = await adapter.extract(example.meeting);
      successfulExtractions++;
      if (adapter instanceof OpenRouterExtractionAdapter) {
        rawContent = adapter.getLastRawResponse();
      }
    } catch (err) {
      failedExtractions++;
      const category =
        err instanceof OpenRouterBaseError ? err.category : "UNHANDLED_ERROR";
      const message = (err as Error).message;
      const snippet =
        err instanceof OpenRouterBaseError ? err.rawSnippet : undefined;

      failureRecord = {
        exampleId: example.id,
        category,
        message,
        rawSnippet: snippet,
      };
      failures.push(failureRecord);

      // Save failure artifact
      fs.writeFileSync(
        path.join(outputDir, `failure-${example.id}.json`),
        JSON.stringify(failureRecord, null, 2),
        "utf-8"
      );

      // On HTTP 429, halt evaluation immediately to preserve quota and avoid repeated upstream failures
      if (err instanceof OpenRouterRateLimitError) {
        break;
      }
    }

    // Save raw response artifact (excluding secrets)
    const rawArtifact = {
      exampleId: example.id,
      meetingId: example.meeting.id,
      model: adapter instanceof OpenRouterExtractionAdapter ? adapter.getModel() : "unknown",
      timestamp: new Date().toISOString(),
      rawModelOutput: rawContent,
      parsedResult: rawResult,
      telemetry:
        adapter instanceof OpenRouterExtractionAdapter
          ? adapter.getLastTelemetry()
          : undefined,
    };

    fs.writeFileSync(
      path.join(outputDir, `raw-${example.id}.json`),
      JSON.stringify(rawArtifact, null, 2),
      "utf-8"
    );

    // Pass through deterministic pipeline
    const pipelineAdapter: IExtractionAdapter = {
      extract: () => rawResult,
    };

    const pipelineResult = await runMeetingPipeline({
      meeting: example.meeting,
      teamDirectory: example.teamDirectory,
      projectDirectory: example.projectDirectory,
      extractor: pipelineAdapter,
      nowIso: evaluationTimestamp,
      allowUnassignedMilestones: true,
    });

    const evalRes = evaluateExample(example, pipelineResult.proposals);
    perExampleResults.push(evalRes.exampleResult);

    // Save evaluated example artifact
    fs.writeFileSync(
      path.join(outputDir, `eval-${example.id}.json`),
      JSON.stringify(evalRes, null, 2),
      "utf-8"
    );

    // Track errors
    for (const err of evalRes.exampleResult.errors) {
      errorCounts[err.type] = (errorCounts[err.type] ?? 0) + 1;
    }

    // Accumulate global stats
    globalStats.totalExpected += example.expectedTasks.length;
    globalStats.totalExtracted += pipelineResult.proposals.length;
    globalStats.tp += evalRes.truePositives;
    globalStats.fp += evalRes.falsePositives;
    globalStats.fn += evalRes.falseNegatives;
    globalStats.ownerCorrect += evalRes.ownerCorrect;
    globalStats.ownerCovered += evalRes.ownerCovered;
    globalStats.dateCorrect += evalRes.dateCorrect;
    globalStats.dateCovered += evalRes.dateCovered;
    globalStats.projectCorrect += evalRes.projectCorrect;
    globalStats.projectCovered += evalRes.projectCovered;
    globalStats.expectedUnassignedOwnerCount += evalRes.expectedUnassignedOwnerCount;
    globalStats.unsupportedOwnerCount += evalRes.unsupportedOwnerCount;
    globalStats.expectedUnsetDateCount += evalRes.expectedUnsetDateCount;
    globalStats.unsupportedDateCount += evalRes.unsupportedDateCount;
    globalStats.evidenceCorrect += evalRes.evidenceCorrect;
    globalStats.ambiguityCorrect += evalRes.ambiguityCorrect;
    globalStats.correctlyFlaggedAmbiguityCount +=
      evalRes.correctlyFlaggedAmbiguityCount;
    globalStats.missedAmbiguityCount += evalRes.missedAmbiguityCount;
    globalStats.incorrectlyFlaggedAmbiguityCount +=
      evalRes.incorrectlyFlaggedAmbiguityCount;
    globalStats.expectedDeps += evalRes.expectedDepsCount;
    globalStats.extractedDeps += evalRes.extractedDepsCount;
    globalStats.matchedDeps += evalRes.matchedDepsCount;

    // Accumulate category stats
    for (const tag of example.tags) {
      if (!categoryStats.has(tag)) {
        categoryStats.set(tag, createEmptyStats());
      }
      const cat = categoryStats.get(tag)!;
      cat.totalExpected += example.expectedTasks.length;
      cat.totalExtracted += pipelineResult.proposals.length;
      cat.tp += evalRes.truePositives;
      cat.fp += evalRes.falsePositives;
      cat.fn += evalRes.falseNegatives;
      cat.ownerCorrect += evalRes.ownerCorrect;
      cat.ownerCovered += evalRes.ownerCovered;
      cat.dateCorrect += evalRes.dateCorrect;
      cat.dateCovered += evalRes.dateCovered;
      cat.projectCorrect += evalRes.projectCorrect;
      cat.projectCovered += evalRes.projectCovered;
      cat.expectedUnassignedOwnerCount += evalRes.expectedUnassignedOwnerCount;
      cat.unsupportedOwnerCount += evalRes.unsupportedOwnerCount;
      cat.expectedUnsetDateCount += evalRes.expectedUnsetDateCount;
      cat.unsupportedDateCount += evalRes.unsupportedDateCount;
      cat.evidenceCorrect += evalRes.evidenceCorrect;
      cat.ambiguityCorrect += evalRes.ambiguityCorrect;
      cat.correctlyFlaggedAmbiguityCount +=
        evalRes.correctlyFlaggedAmbiguityCount;
      cat.missedAmbiguityCount += evalRes.missedAmbiguityCount;
      cat.incorrectlyFlaggedAmbiguityCount +=
        evalRes.incorrectlyFlaggedAmbiguityCount;
      cat.expectedDeps += evalRes.expectedDepsCount;
      cat.extractedDeps += evalRes.extractedDepsCount;
      cat.matchedDeps += evalRes.matchedDepsCount;
    }

    // Delay between calls to prevent rate limit spikes
    if (idx < examplesToRun.length - 1 && delayMs > 0) {
      await new Promise((res) => setTimeout(res, delayMs));
    }
  }

  const overallMetrics = computeMetrics(globalStats);
  const categoryMetrics: Record<string, BenchmarkMetrics> = {};
  for (const [tag, catStats] of categoryStats.entries()) {
    categoryMetrics[tag] = computeMetrics(catStats);
  }

  const unsupportedOrInventedFieldsCount =
    globalStats.unsupportedOwnerCount +
    globalStats.unsupportedDateCount +
    errorCounts["FALSE_COMMITMENT"] +
    errorCounts["FALSE_DEPENDENCY"];

  const report: BenchmarkReport = {
    datasetVersion: `${dataset.version} (Development / Evaluation Benchmark)`,
    adapterName,
    adapterVersion: "1.0.0",
    evaluationTimestamp,
    overallMetrics,
    categoryMetrics,
    perExampleResults,
    errorClassifications: errorCounts,
    unsupportedOrInventedFieldsCount,
  };

  // Write full machine-readable report
  fs.writeFileSync(
    path.join(outputDir, "benchmark-report.json"),
    JSON.stringify(report, null, 2),
    "utf-8"
  );

  // Write human-readable markdown report
  const markdownReport = generateMarkdownBenchmarkReport(
    report,
    failures,
    successfulExtractions,
    failedExtractions
  );

  fs.writeFileSync(
    path.join(outputDir, "benchmark-report.md"),
    markdownReport,
    "utf-8"
  );

  return {
    report,
    artifactsDir: outputDir,
    totalExamples: examplesToRun.length,
    successfulExtractions,
    failedExtractions,
    failures,
  };
}

function generateMarkdownBenchmarkReport(
  report: BenchmarkReport,
  failures: ExampleFailureRecord[],
  successful: number,
  failed: number
): string {
  const m = report.overallMetrics;

  return `# Ops Brain — Gold Benchmark Evaluation Report

**Dataset**: ${report.datasetVersion}  
**Model / Gateway**: ${report.adapterName}  
**Evaluation Timestamp**: ${report.evaluationTimestamp}  
**Examples Processed**: ${report.perExampleResults.length} (${successful} succeeded, ${failed} failed)  

---

## 1. Overall Performance Summary

| Metric | Score | Detail (Numerator / Denominator) |
| :--- | :--- | :--- |
| **Task Precision** | ${(m.precision * 100).toFixed(1)}% | ${m.truePositives} TP / ${m.totalExtractedTasks} Extracted |
| **Task Recall** | ${(m.recall * 100).toFixed(1)}% | ${m.truePositives} TP / ${m.totalExpectedTasks} Expected |
| **Task F1 Score** | ${(m.f1 * 100).toFixed(1)}% | Harmonic mean of precision & recall |
| **Owner Accuracy** | ${(m.ownerAccuracy * 100).toFixed(1)}% | Evaluated on correctly matched tasks |
| **Owner Coverage** | ${(m.ownerCoverage * 100).toFixed(1)}% | Resolved or legitimate UNASSIGNED |
| **Date Accuracy** | ${(m.dateAccuracy * 100).toFixed(1)}% | Evaluated on correctly matched tasks |
| **Date Coverage** | ${(m.dateCoverage * 100).toFixed(1)}% | Resolved or legitimate UNSET |
| **Project Accuracy** | ${(m.projectAccuracy * 100).toFixed(1)}% | Evaluated on correctly matched tasks |
| **Project Coverage** | ${(m.projectCoverage * 100).toFixed(1)}% | Resolved or legitimate UNASSIGNED |
| **Dependency Precision** | ${(m.dependencyPrecision * 100).toFixed(1)}% | Matched deps / Extracted deps |
| **Dependency Recall** | ${(m.dependencyRecall * 100).toFixed(1)}% | Matched deps / Expected deps |
| **Dependency F1** | ${(m.dependencyF1 * 100).toFixed(1)}% | Harmonic mean of dep precision & recall |
| **False Commitment Rate** | ${(m.falseCommitmentRate * 100).toFixed(1)}% | ${m.falsePositives} FP / ${m.totalExtractedTasks} Extracted |
| **Unsupported Owner Rate** | ${(m.unsupportedOwnerRate * 100).toFixed(1)}% | Hallucinated owners on UNASSIGNED tasks |
| **Unsupported Date Rate** | ${(m.unsupportedDateRate * 100).toFixed(1)}% | Hallucinated dates on UNSET tasks |
| **Evidence Provenance Rate** | ${(m.evidenceProvenanceRate * 100).toFixed(1)}% | Verbatim quotes verified in source notes |
| **Ambiguity Precision** | ${(m.ambiguityPrecision * 100).toFixed(1)}% | Correctly flagged / Total flagged ambiguity |
| **Ambiguity Recall** | ${(m.ambiguityRecall * 100).toFixed(1)}% | Correctly flagged / Total expected ambiguity |
| **Ambiguity F1** | ${(m.ambiguityF1 * 100).toFixed(1)}% | Harmonic mean of ambiguity prec & rec |

---

## 2. Failures & Malformed Outputs (${failures.length})

${
  failures.length === 0
    ? "_No extraction failures or malformed outputs occurred._"
    : failures
        .map(
          (f, idx) =>
            `${idx + 1}. **[${f.exampleId}]** \`${f.category}\`: ${f.message}`
        )
        .join("\n")
}

---

## 3. Error Classifications

| Error Category | Count | Description |
| :--- | :--- | :--- |
${Object.entries(report.errorClassifications)
  .map(([type, count]) => `| \`${type}\` | ${count} | |`)
  .join("\n")}
`;
}
