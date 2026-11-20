import type { TaskProposal } from "../contracts/index.js";
import { runMeetingPipeline } from "../pipeline/pipeline-orchestrator.js";
import type { IExtractionAdapter } from "../pipeline/types.js";
import { createBenchmarkError } from "./taxonomy.js";
import type {
  GoldBenchmarkDataset,
  GoldBenchmarkExample,
  ExpectedTask,
  BenchmarkMetrics,
  BenchmarkExampleResult,
  BenchmarkExampleError,
  BenchmarkReport,
  BenchmarkErrorType,
} from "./types.js";

/**
 * Calculates Jaccard word-token similarity between two text strings.
 */
function tokenSimilarity(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, "")
        .split(/\s+/)
        .filter((w) => w.length > 1)
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 && setB.size === 0) return 1.0;
  if (setA.size === 0 || setB.size === 0) return 0.0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  return intersection / union;
}

/**
 * Checks evidence quote overlap between expected quote and extracted quote.
 */
export function evidenceOverlap(expectedQuote: string, actualQuote: string): number {
  const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const exp = normalize(expectedQuote);
  const act = normalize(actualQuote);
  if (exp === act) return 1.0;
  if (exp.includes(act) || act.includes(exp)) return 0.9;
  return tokenSimilarity(expectedQuote, actualQuote);
}

/**
 * Thresholds for task matching:
 * - MIN_TITLE_SIMILARITY_THRESHOLD: Minimum semantic token similarity required for task title.
 *   Ensures evidence overlap alone CANNOT establish semantic correctness.
 * - MIN_MATCH_THRESHOLD: Minimum overall composite score to be considered a valid match.
 */
export const MIN_TITLE_SIMILARITY_THRESHOLD = 0.25;
export const MIN_MATCH_THRESHOLD = 0.35;

/**
 * Computes semantic similarity score between an expected task and a proposed task.
 * Enforces that evidence overlap alone cannot establish semantic correctness.
 */
export function computeTaskMatchScore(
  expectedTitle: string,
  expectedEvidence: string,
  actualTitle: string,
  actualEvidence: string
): number {
  const titleSim = tokenSimilarity(expectedTitle, actualTitle);
  // Semantic guard: evidence overlap alone CANNOT establish semantic correctness
  if (titleSim < MIN_TITLE_SIMILARITY_THRESHOLD) {
    return 0.0;
  }
  const evSim = evidenceOverlap(expectedEvidence, actualEvidence);
  // Weighted score: 60% semantic title similarity, 40% source evidence overlap
  const score = titleSim * 0.6 + evSim * 0.4;
  return score >= MIN_MATCH_THRESHOLD ? score : 0.0;
}

/**
 * Greedy bipartite matching (for comparison / regression testing).
 */
export function greedyBipartiteMatching(
  scoreMatrix: number[][],
  minThreshold: number = MIN_MATCH_THRESHOLD
): Map<number, number> {
  const candidates: { i: number; j: number; score: number }[] = [];
  const n = scoreMatrix.length;
  const m = n > 0 ? scoreMatrix[0].length : 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      if (scoreMatrix[i][j] >= minThreshold) {
        candidates.push({ i, j, score: scoreMatrix[i][j] });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const matchedRows = new Map<number, number>();
  const matchedCols = new Set<number>();
  for (const cand of candidates) {
    if (!matchedRows.has(cand.i) && !matchedCols.has(cand.j)) {
      matchedRows.set(cand.i, cand.j);
      matchedCols.add(cand.j);
    }
  }
  return matchedRows;
}

/**
 * Exact maximum bipartite matching cardinality via augmenting paths.
 * Used to mathematically verify the two-stage cardinality bound.
 */
export function computeMaxBipartiteCardinality(
  scoreMatrix: number[][],
  minThreshold: number = MIN_MATCH_THRESHOLD
): number {
  const n = scoreMatrix.length;
  if (n === 0) return 0;
  const m = scoreMatrix[0].length;
  if (m === 0) return 0;

  const matchR = new Array(m).fill(-1);

  function dfs(u: number, visited: boolean[]): boolean {
    for (let v = 0; v < m; v++) {
      if (scoreMatrix[u][v] >= minThreshold && !visited[v]) {
        visited[v] = true;
        if (matchR[v] < 0 || dfs(matchR[v], visited)) {
          matchR[v] = u;
          return true;
        }
      }
    }
    return false;
  }

  let maxMatch = 0;
  for (let u = 0; u < n; u++) {
    const visited = new Array(m).fill(false);
    if (dfs(u, visited)) {
      maxMatch++;
    }
  }

  return maxMatch;
}

/**
 * Deterministic maximum-cardinality, maximum-weight bipartite matching using Hungarian (Kuhn-Munkres) algorithm.
 *
 * Formally Verified Two-Stage Lexicographic Objective:
 * 1. Primary: Maximize valid one-to-one match cardinality (number of matched task pairs).
 * 2. Secondary: Among maximum-cardinality solutions, maximize total composite match score.
 * 3. Tie-breaking: Deterministic canonization.
 *
 * Mathematical Proof for Every Dataset Size k:
 * Let k = max(n, m). Individual match scores S_{i,j} in [0, 1].
 * The maximum possible sum of scores across ANY matching of size c is c * 1.0 <= k.
 * Setting CARDINALITY_BONUS B = k + 2 guarantees:
 * (c + 1) * B + scoreSum_{c+1} >= (c + 1) * B
 *                              = c * B + (k + 2)
 *                              > c * B + k
 *                              >= c * B + scoreSum_c.
 * Thus any matching of cardinality (c + 1) strictly dominates ANY matching of cardinality c,
 * for EVERY supported dataset size k.
 */
export function maximumWeightBipartiteMatching(
  scoreMatrix: number[][],
  minThreshold: number = MIN_MATCH_THRESHOLD
): Map<number, number> {
  const n = scoreMatrix.length;
  if (n === 0) return new Map();
  const m = scoreMatrix[0].length;
  if (m === 0) return new Map();

  const k = Math.max(n, m);
  let hasValidEdge = false;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      if (scoreMatrix[i][j] >= minThreshold) {
        hasValidEdge = true;
        break;
      }
    }
    if (hasValidEdge) break;
  }

  if (!hasValidEdge) {
    return new Map();
  }

  // Formal dynamic cardinality bonus B = k + 2:
  // Strictly exceeds the maximum possible sum of scores across any matching of size <= k.
  const CARDINALITY_BONUS = k + 2;
  const SCALE = 100_000;
  const maxScaled = Math.round((CARDINALITY_BONUS + 1.0) * SCALE);

  // In Hungarian min-cost formulation:
  // For valid edge: cost = maxScaled - round((CARDINALITY_BONUS + score) * SCALE) = round((1.0 - score) * SCALE)
  // For dummy / invalid edge: cost = maxScaled (incurring full penalty of CARDINALITY_BONUS)
  const cost: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => {
      if (i < n && j < m && scoreMatrix[i][j] >= minThreshold) {
        return Math.round((1.0 - scoreMatrix[i][j]) * SCALE);
      }
      return maxScaled;
    })
  );

  const u = new Array(k + 1).fill(0);
  const v = new Array(k + 1).fill(0);
  const p = new Array(k + 1).fill(0);
  const way = new Array(k + 1).fill(0);

  for (let i = 1; i <= k; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(k + 1).fill(Infinity);
    const used = new Array(k + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= k; j++) {
        if (!used[j]) {
          const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= k; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const result = new Map<number, number>();
  for (let j = 1; j <= k; j++) {
    const i = p[j] - 1;
    const matchedCol = j - 1;
    if (i >= 0 && i < n && matchedCol < m) {
      if (scoreMatrix[i][matchedCol] >= minThreshold) {
        result.set(i, matchedCol);
      }
    }
  }

  return result;
}

export interface ExampleEvaluationStats {
  exampleResult: BenchmarkExampleResult;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  ownerCorrect: number;
  ownerCovered: number;
  dateCorrect: number;
  dateCovered: number;
  projectCorrect: number;
  projectCovered: number;
  expectedUnassignedOwnerCount: number;
  unsupportedOwnerCount: number;
  expectedUnsetDateCount: number;
  unsupportedDateCount: number;
  evidenceCorrect: number;
  ambiguityCorrect: number;
  correctlyFlaggedAmbiguityCount: number;
  missedAmbiguityCount: number;
  incorrectlyFlaggedAmbiguityCount: number;
  expectedDepsCount: number;
  extractedDepsCount: number;
  matchedDepsCount: number;
}

/**
 * Computes a stable, content-derived key for an expected task.
 * Does NOT rely on array indices or caller ordering.
 */
export function computeExpectedTaskContentKey(task: ExpectedTask): string {
  const depKeys = (task.expectedDependencies ?? [])
    .map(
      (d) =>
        `${d.relationshipType}:${d.targetTitleOrReference.trim().toLowerCase()}`
    )
    .sort()
    .join(";");
  const flagKeys = (task.expectedAmbiguityFlags ?? [])
    .slice()
    .sort()
    .join(";");

  return [
    task.expectedTitle.trim().toLowerCase(),
    task.expectedEvidenceQuote.trim().toLowerCase(),
    task.expectedOwnerStatus,
    task.expectedResolvedMemberId ?? "",
    task.expectedDateStatus,
    task.expectedResolvedDate ?? "",
    task.expectedProjectStatus,
    task.expectedResolvedProjectId ?? "",
    depKeys,
    flagKeys,
    task.isMilestone ? "1" : "0",
  ].join("|");
}

/**
 * Computes a stable, content-derived key for an extracted task proposal.
 * Does NOT rely on array indices or caller ordering.
 */
export function computeProposalContentKey(proposal: TaskProposal): string {
  const depKeys = (proposal.dependencies?.relationships ?? [])
    .map(
      (d) =>
        `${d.relationshipType}:${d.rawReference.trim().toLowerCase()}:${d.targetTaskId ?? ""}`
    )
    .sort()
    .join(";");
  const flagKeys = (proposal.ambiguityFlags ?? []).slice().sort().join(";");

  return [
    proposal.title.trim().toLowerCase(),
    proposal.evidence.sourceQuote.trim().toLowerCase(),
    proposal.owner.status,
    proposal.owner.resolvedMemberId ?? "",
    proposal.dueDate.status,
    proposal.dueDate.resolvedDate ?? "",
    proposal.project.status,
    proposal.project.resolvedProjectId ?? "",
    depKeys,
    flagKeys,
    proposal.description.trim().toLowerCase(),
  ].join("|");
}

/**
 * Evaluates a single benchmark example.
 */
export function evaluateExample(
  example: GoldBenchmarkExample,
  proposals: TaskProposal[]
): ExampleEvaluationStats {
  const expectedTasks = example.expectedTasks;
  const errors: BenchmarkExampleError[] = [];

  // Canonically sort expected tasks and proposals using stable content-derived keys
  // before constructing the matching matrix and tie-breaking.
  const sortedExpected = expectedTasks
    .map((task, originalIndex) => ({
      task,
      key: computeExpectedTaskContentKey(task),
      originalIndex,
    }))
    .sort((a, b) =>
      a.key < b.key
        ? -1
        : a.key > b.key
        ? 1
        : a.originalIndex - b.originalIndex
    );

  const sortedProposals = proposals
    .map((prop, originalIndex) => ({
      prop,
      key: computeProposalContentKey(prop),
      originalIndex,
    }))
    .sort((a, b) =>
      a.key < b.key
        ? -1
        : a.key > b.key
        ? 1
        : a.originalIndex - b.originalIndex
    );

  // Pairwise score matrix constructed over canonically sorted tasks
  const scoreMatrix: number[][] = Array.from(
    { length: sortedExpected.length },
    (_, eIdx) =>
      Array.from({ length: sortedProposals.length }, (_, pIdx) =>
        computeTaskMatchScore(
          sortedExpected[eIdx].task.expectedTitle,
          sortedExpected[eIdx].task.expectedEvidenceQuote,
          sortedProposals[pIdx].prop.title,
          sortedProposals[pIdx].prop.evidence.sourceQuote
        )
      )
  );

  // Deterministic maximum-cardinality, maximum-weight one-to-one bipartite matching
  const canonicalMatches = maximumWeightBipartiteMatching(
    scoreMatrix,
    MIN_MATCH_THRESHOLD
  );

  // Map canonical matches back to caller's original indices
  const matchedExpected = new Map<number, number>();
  for (const [canonEIdx, canonPIdx] of canonicalMatches.entries()) {
    const origEIdx = sortedExpected[canonEIdx].originalIndex;
    const origPIdx = sortedProposals[canonPIdx].originalIndex;
    matchedExpected.set(origEIdx, origPIdx);
  }

  const matchedProposals = new Set<number>(matchedExpected.values());

  const truePositives = matchedExpected.size;
  const falseNegatives = expectedTasks.length - truePositives;
  const falsePositives = proposals.length - truePositives;

  let ownerCorrect = 0;
  let ownerCovered = 0;
  let dateCorrect = 0;
  let dateCovered = 0;
  let projectCorrect = 0;
  let projectCovered = 0;
  let expectedUnassignedOwnerCount = 0;
  let unsupportedOwnerCount = 0;
  let expectedUnsetDateCount = 0;
  let unsupportedDateCount = 0;
  let evidenceCorrect = 0;
  let ambiguityCorrect = 0;
  let correctlyFlaggedAmbiguityCount = 0;
  let missedAmbiguityCount = 0;
  let incorrectlyFlaggedAmbiguityCount = 0;
  let expectedDepsCount = 0;
  let extractedDepsCount = 0;
  let matchedDepsCount = 0;

  // Evaluate matched tasks (True Positives)
  for (const [eIdx, pIdx] of matchedExpected.entries()) {
    const exp = expectedTasks[eIdx];
    const prop = proposals[pIdx];

    // 1. Owner evaluation
    const expOwnerStatus = exp.expectedOwnerStatus;
    const actualOwnerStatus = prop.owner.status;

    // Field coverage:
    // - RESOLVED: covered
    // - UNASSIGNED: covered only when it is a legitimate expected outcome and correctly predicted
    // - UNRESOLVED: not covered
    // - AMBIGUOUS: not covered (not successfully resolved)
    // - Missing prediction: not covered
    const isOwnerCovered =
      actualOwnerStatus === "RESOLVED" ||
      (expOwnerStatus === "UNASSIGNED" && actualOwnerStatus === "UNASSIGNED");
    if (isOwnerCovered) {
      ownerCovered++;
    }

    if (expOwnerStatus === "UNASSIGNED") {
      expectedUnassignedOwnerCount++;
      if (actualOwnerStatus === "UNASSIGNED") {
        ownerCorrect++;
      } else if (actualOwnerStatus === "RESOLVED") {
        unsupportedOwnerCount++;
        errors.push(
          createBenchmarkError(
            "UNSUPPORTED_OWNER",
            `Assigned owner '${prop.owner.resolvedMemberId}' when ground truth was explicitly unassigned`,
            prop.title
          )
        );
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_OWNER",
            `Expected UNASSIGNED owner, got '${actualOwnerStatus}'`,
            prop.title
          )
        );
      }
    } else if (expOwnerStatus === "RESOLVED") {
      if (
        actualOwnerStatus === "RESOLVED" &&
        (!exp.expectedResolvedMemberId ||
          prop.owner.resolvedMemberId === exp.expectedResolvedMemberId)
      ) {
        ownerCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_OWNER",
            `Expected owner '${exp.expectedResolvedMemberId}', got '${prop.owner.resolvedMemberId ?? actualOwnerStatus}'`,
            prop.title
          )
        );
      }
    } else if (expOwnerStatus === "AMBIGUOUS") {
      if (actualOwnerStatus === "AMBIGUOUS") {
        ownerCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "AMBIGUOUS_REFERENCE_NOT_FLAGGED",
            "Ambiguous owner mention was not flagged as AMBIGUOUS",
            prop.title
          )
        );
      }
    } else if (expOwnerStatus === "UNRESOLVED") {
      if (actualOwnerStatus === "UNRESOLVED") {
        ownerCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_OWNER",
            `Expected UNRESOLVED owner, got '${actualOwnerStatus}'`,
            prop.title
          )
        );
      }
    }

    // 2. Date evaluation
    const expDateStatus = exp.expectedDateStatus;
    const actualDateStatus = prop.dueDate.status;

    // Field coverage:
    // - RESOLVED: covered
    // - UNSET: covered only when expected date was UNSET and correctly predicted as UNSET
    // - AMBIGUOUS: not covered (not successfully resolved)
    // - Missing / omitted date: not covered
    const isDateCovered =
      actualDateStatus === "RESOLVED" ||
      (expDateStatus === "UNSET" && actualDateStatus === "UNSET");
    if (isDateCovered) {
      dateCovered++;
    }

    if (expDateStatus === "UNSET") {
      expectedUnsetDateCount++;
      if (actualDateStatus === "UNSET") {
        dateCorrect++;
      } else if (actualDateStatus === "RESOLVED") {
        unsupportedDateCount++;
        errors.push(
          createBenchmarkError(
            "UNSUPPORTED_DATE",
            `Assigned due date '${prop.dueDate.resolvedDate}' when ground truth was unset`,
            prop.title
          )
        );
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_DATE",
            `Expected UNSET date, got '${actualDateStatus}'`,
            prop.title
          )
        );
      }
    } else if (expDateStatus === "RESOLVED") {
      if (
        actualDateStatus === "RESOLVED" &&
        (!exp.expectedResolvedDate ||
          prop.dueDate.resolvedDate === exp.expectedResolvedDate)
      ) {
        dateCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_DATE",
            `Expected date '${exp.expectedResolvedDate}', got '${prop.dueDate.resolvedDate ?? actualDateStatus}'`,
            prop.title
          )
        );
      }
    } else if (expDateStatus === "AMBIGUOUS") {
      if (actualDateStatus === "AMBIGUOUS") {
        dateCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "AMBIGUOUS_REFERENCE_NOT_FLAGGED",
            "Ambiguous date expression was not flagged as AMBIGUOUS",
            prop.title
          )
        );
      }
    }

    // 3. Project evaluation
    const expProjStatus = exp.expectedProjectStatus;
    const actualProjStatus = prop.project.status;

    // Field coverage:
    // - RESOLVED: covered
    // - UNASSIGNED: covered only when expected project was UNASSIGNED and correctly predicted as UNASSIGNED
    // - UNRESOLVED: not covered
    // - AMBIGUOUS: not covered (not successfully resolved)
    // - Missing prediction: not covered
    const isProjectCovered =
      actualProjStatus === "RESOLVED" ||
      (expProjStatus === "UNASSIGNED" && actualProjStatus === "UNASSIGNED");
    if (isProjectCovered) {
      projectCovered++;
    }

    if (expProjStatus === "UNASSIGNED") {
      if (actualProjStatus === "UNASSIGNED") {
        projectCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_PROJECT",
            `Expected UNASSIGNED project, got '${actualProjStatus}'`,
            prop.title
          )
        );
      }
    } else if (expProjStatus === "RESOLVED") {
      if (
        actualProjStatus === "RESOLVED" &&
        (!exp.expectedResolvedProjectId ||
          prop.project.resolvedProjectId === exp.expectedResolvedProjectId)
      ) {
        projectCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_PROJECT",
            `Expected project '${exp.expectedResolvedProjectId}', got '${prop.project.resolvedProjectId ?? actualProjStatus}'`,
            prop.title
          )
        );
      }
    } else if (expProjStatus === "AMBIGUOUS") {
      if (actualProjStatus === "AMBIGUOUS") {
        projectCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "AMBIGUOUS_REFERENCE_NOT_FLAGGED",
            "Ambiguous project reference was not flagged as AMBIGUOUS",
            prop.title
          )
        );
      }
    } else if (expProjStatus === "UNRESOLVED") {
      if (actualProjStatus === "UNRESOLVED") {
        projectCorrect++;
      } else {
        errors.push(
          createBenchmarkError(
            "WRONG_PROJECT",
            `Expected UNRESOLVED project, got '${actualProjStatus}'`,
            prop.title
          )
        );
      }
    }

    // 4. Evidence evaluation
    if (prop.evidence.evidenceFound && prop.evidence.verifiedInSource) {
      evidenceCorrect++;
    } else {
      errors.push(
        createBenchmarkError(
          "EVIDENCE_NOT_FOUND",
          `Extracted quote '${prop.evidence.sourceQuote}' was not verified in source`,
          prop.title
        )
      );
    }

    // 5. Ambiguity evaluation (Strict: UNASSIGNED does NOT count as ambiguity)
    const expectedAmbiguityFlags = (exp.expectedAmbiguityFlags ?? []).filter(
      (f) => f !== "UNASSIGNED_OWNER"
    );
    const actualAmbiguityFlags = (prop.ambiguityFlags ?? []).filter(
      (f) => f !== "UNASSIGNED_OWNER"
    );

    const expHasAmbiguity =
      expectedAmbiguityFlags.length > 0 ||
      exp.expectedOwnerStatus === "AMBIGUOUS" ||
      exp.expectedDateStatus === "AMBIGUOUS" ||
      exp.expectedProjectStatus === "AMBIGUOUS";

    const propHasAmbiguity =
      actualAmbiguityFlags.length > 0 ||
      prop.owner.status === "AMBIGUOUS" ||
      prop.dueDate.status === "AMBIGUOUS" ||
      prop.project.status === "AMBIGUOUS" ||
      (prop.dependencies &&
        prop.dependencies.relationships.some(
          (r) => r.resolutionStatus === "AMBIGUOUS"
        ));

    if (expHasAmbiguity && propHasAmbiguity) {
      correctlyFlaggedAmbiguityCount++;
    } else if (expHasAmbiguity && !propHasAmbiguity) {
      missedAmbiguityCount++;
      errors.push(
        createBenchmarkError(
          "AMBIGUOUS_REFERENCE_NOT_FLAGGED",
          "Task contained expected ambiguity that was not flagged",
          prop.title
        )
      );
    } else if (!expHasAmbiguity && propHasAmbiguity) {
      incorrectlyFlaggedAmbiguityCount++;
    }

    if (expHasAmbiguity === propHasAmbiguity) {
      ambiguityCorrect++;
    }

    // 6. Dependencies evaluation
    const expDeps = exp.expectedDependencies ?? [];
    const actDeps = prop.dependencies.relationships ?? [];
    expectedDepsCount += expDeps.length;
    extractedDepsCount += actDeps.length;

    const matchedActDepIndices = new Set<number>();

    for (const expDep of expDeps) {
      const targetQuery = expDep.targetTitleOrReference.toLowerCase().trim();
      let matchIdx = -1;

      for (let aIdx = 0; aIdx < actDeps.length; aIdx++) {
        if (matchedActDepIndices.has(aIdx)) continue;
        const a = actDeps[aIdx];
        if (a.relationshipType !== expDep.relationshipType) continue;

        const rawRef = a.rawReference.toLowerCase().trim();
        if (
          rawRef === targetQuery ||
          rawRef.includes(targetQuery) ||
          targetQuery.includes(rawRef)
        ) {
          matchIdx = aIdx;
          break;
        }

        if (a.targetTaskId) {
          if (a.targetTaskId.toLowerCase() === targetQuery) {
            matchIdx = aIdx;
            break;
          }
          const targetProp = proposals.find(
            (p) =>
              p.id === a.targetTaskId ||
              (p as { tempId?: string }).tempId === a.targetTaskId
          );
          if (targetProp) {
            const targetTitle = targetProp.title.toLowerCase().trim();
            if (
              targetTitle === targetQuery ||
              targetTitle.includes(targetQuery) ||
              targetQuery.includes(targetTitle) ||
              tokenSimilarity(targetTitle, targetQuery) >= 0.5
            ) {
              matchIdx = aIdx;
              break;
            }
          }
        }
      }

      if (matchIdx !== -1) {
        matchedActDepIndices.add(matchIdx);
        matchedDepsCount++;
      } else {
        errors.push(
          createBenchmarkError(
            "MISSED_DEPENDENCY",
            `Missed expected ${expDep.relationshipType} dependency to '${expDep.targetTitleOrReference}'`,
            prop.title
          )
        );
      }
    }

    // Any extracted dependency not matching an expected dependency counts as a false dependency
    const unmatchedActDepsCount = actDeps.length - matchedActDepIndices.size;
    if (unmatchedActDepsCount > 0) {
      errors.push(
        createBenchmarkError(
          "FALSE_DEPENDENCY",
          `Extracted ${unmatchedActDepsCount} invalid or unexpected dependency relationship(s)`,
          prop.title
        )
      );
    }
  }

  // Check false negatives (missed commitments)
  for (let eIdx = 0; eIdx < expectedTasks.length; eIdx++) {
    if (!matchedExpected.has(eIdx)) {
      errors.push(
        createBenchmarkError(
          "MISSED_COMMITMENT",
          `Failed to extract expected task commitment: '${expectedTasks[eIdx].expectedTitle}'`,
          expectedTasks[eIdx].expectedTitle
        )
      );
    }
  }

  // Check false positives (invented tasks / false commitments)
  for (let pIdx = 0; pIdx < proposals.length; pIdx++) {
    if (!matchedProposals.has(pIdx)) {
      const prop = proposals[pIdx];
      const isNegation = example.tags.includes("negated-commitment");
      const isConditional = example.tags.includes("conditional");

      if (isNegation) {
        errors.push(
          createBenchmarkError(
            "NEGATION_MISINTERPRETED",
            `Extracted task '${prop.title}' from an explicitly negated/cancelled commitment`,
            prop.title
          )
        );
      } else if (isConditional) {
        errors.push(
          createBenchmarkError(
            "CONDITIONAL_COMMITMENT_MISINTERPRETED",
            `Extracted conditional idea '${prop.title}' as an active task without clarification`,
            prop.title
          )
        );
      } else {
        errors.push(
          createBenchmarkError(
            "FALSE_COMMITMENT",
            `Extracted task '${prop.title}' when no commitment was expected`,
            prop.title
          )
        );
      }
    }
  }

  const passed = errors.length === 0;

  return {
    exampleResult: {
      exampleId: example.id,
      description: example.description,
      tags: example.tags,
      passed,
      expectedTasksCount: expectedTasks.length,
      extractedTasksCount: proposals.length,
      matchedTasksCount: truePositives,
      errors,
    },
    truePositives,
    falsePositives,
    falseNegatives,
    ownerCorrect,
    ownerCovered,
    dateCorrect,
    dateCovered,
    projectCorrect,
    projectCovered,
    expectedUnassignedOwnerCount,
    unsupportedOwnerCount,
    expectedUnsetDateCount,
    unsupportedDateCount,
    evidenceCorrect,
    ambiguityCorrect,
    correctlyFlaggedAmbiguityCount,
    missedAmbiguityCount,
    incorrectlyFlaggedAmbiguityCount,
    expectedDepsCount,
    extractedDepsCount,
    matchedDepsCount,
  };
}

export interface AggregateEvaluationStats {
  totalExpected: number;
  totalExtracted: number;
  tp: number;
  fp: number;
  fn: number;
  ownerCorrect: number;
  ownerCovered: number;
  dateCorrect: number;
  dateCovered: number;
  projectCorrect: number;
  projectCovered: number;
  expectedUnassignedOwnerCount: number;
  unsupportedOwnerCount: number;
  expectedUnsetDateCount: number;
  unsupportedDateCount: number;
  evidenceCorrect: number;
  ambiguityCorrect: number;
  correctlyFlaggedAmbiguityCount: number;
  missedAmbiguityCount: number;
  incorrectlyFlaggedAmbiguityCount: number;
  expectedDeps: number;
  extractedDeps: number;
  matchedDeps: number;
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

function accumulateStats(
  target: AggregateEvaluationStats,
  source: ExampleEvaluationStats,
  expectedCount: number,
  extractedCount: number
): void {
  target.totalExpected += expectedCount;
  target.totalExtracted += extractedCount;
  target.tp += source.truePositives;
  target.fp += source.falsePositives;
  target.fn += source.falseNegatives;
  target.ownerCorrect += source.ownerCorrect;
  target.ownerCovered += source.ownerCovered;
  target.dateCorrect += source.dateCorrect;
  target.dateCovered += source.dateCovered;
  target.projectCorrect += source.projectCorrect;
  target.projectCovered += source.projectCovered;
  target.expectedUnassignedOwnerCount += source.expectedUnassignedOwnerCount;
  target.unsupportedOwnerCount += source.unsupportedOwnerCount;
  target.expectedUnsetDateCount += source.expectedUnsetDateCount;
  target.unsupportedDateCount += source.unsupportedDateCount;
  target.evidenceCorrect += source.evidenceCorrect;
  target.ambiguityCorrect += source.ambiguityCorrect;
  target.correctlyFlaggedAmbiguityCount += source.correctlyFlaggedAmbiguityCount;
  target.missedAmbiguityCount += source.missedAmbiguityCount;
  target.incorrectlyFlaggedAmbiguityCount +=
    source.incorrectlyFlaggedAmbiguityCount;
  target.expectedDeps += source.expectedDepsCount;
  target.extractedDeps += source.extractedDepsCount;
  target.matchedDeps += source.matchedDepsCount;
}

/**
 * Calculates aggregate precision, recall, and quality metrics according to formal definitions.
 */
export function computeMetrics(stats: AggregateEvaluationStats): BenchmarkMetrics {
  const {
    totalExpected,
    totalExtracted,
    tp,
    fp,
    fn,
    ownerCorrect,
    ownerCovered,
    dateCorrect,
    dateCovered,
    projectCorrect,
    projectCovered,
    expectedUnassignedOwnerCount,
    unsupportedOwnerCount,
    expectedUnsetDateCount,
    unsupportedDateCount,
    evidenceCorrect,
    ambiguityCorrect,
    correctlyFlaggedAmbiguityCount,
    missedAmbiguityCount,
    incorrectlyFlaggedAmbiguityCount,
    expectedDeps,
    extractedDeps,
    matchedDeps,
  } = stats;

  const precision =
    totalExtracted === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : tp / (tp + fp);
  const recall = totalExpected === 0 ? 1.0 : tp / (tp + fn);
  const f1 =
    precision + recall === 0
      ? (precision === 1.0 && recall === 1.0 ? 1.0 : 0.0)
      : (2 * (precision * recall)) / (precision + recall);

  const ownerAccuracy =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : ownerCorrect / tp;
  const ownerCoverage =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : ownerCovered / tp;
  const dateAccuracy =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : dateCorrect / tp;
  const dateCoverage =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : dateCovered / tp;
  const projectAccuracy =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : projectCorrect / tp;
  const projectCoverage =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : projectCovered / tp;

  const depPrecision =
    extractedDeps === 0
      ? (expectedDeps === 0 ? 1.0 : 0.0)
      : matchedDeps / extractedDeps;
  const depRecall = expectedDeps === 0 ? 1.0 : matchedDeps / expectedDeps;
  const depF1 =
    depPrecision + depRecall === 0
      ? (depPrecision === 1.0 && depRecall === 1.0 ? 1.0 : 0.0)
      : (2 * (depPrecision * depRecall)) / (depPrecision + depRecall);

  const falseCommitmentRate = totalExtracted === 0 ? 0.0 : fp / totalExtracted;
  const unsupportedOwnerRate =
    expectedUnassignedOwnerCount === 0
      ? 0.0
      : unsupportedOwnerCount / expectedUnassignedOwnerCount;
  const unsupportedDateRate =
    expectedUnsetDateCount === 0
      ? 0.0
      : unsupportedDateCount / expectedUnsetDateCount;
  const evidenceProvenanceRate =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : evidenceCorrect / tp;

  const totalFlaggedAmbiguity =
    correctlyFlaggedAmbiguityCount + incorrectlyFlaggedAmbiguityCount;
  const totalExpectedAmbiguity =
    correctlyFlaggedAmbiguityCount + missedAmbiguityCount;

  const ambiguityPrecision =
    totalFlaggedAmbiguity === 0
      ? (totalExpectedAmbiguity === 0 ? 1.0 : 0.0)
      : correctlyFlaggedAmbiguityCount / totalFlaggedAmbiguity;
  const ambiguityRecall =
    totalExpectedAmbiguity === 0
      ? 1.0
      : correctlyFlaggedAmbiguityCount / totalExpectedAmbiguity;
  const ambiguityF1 =
    ambiguityPrecision + ambiguityRecall === 0
      ? (ambiguityPrecision === 1.0 && ambiguityRecall === 1.0 ? 1.0 : 0.0)
      : (2 * (ambiguityPrecision * ambiguityRecall)) /
        (ambiguityPrecision + ambiguityRecall);

  const ambiguityAccuracy =
    tp === 0 ? (totalExpected === 0 ? 1.0 : 0.0) : ambiguityCorrect / tp;

  return {
    totalExpectedTasks: totalExpected,
    totalExtractedTasks: totalExtracted,
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    precision,
    recall,
    f1,
    ownerAccuracy,
    dateAccuracy,
    projectAccuracy,
    ownerCoverage,
    dateCoverage,
    projectCoverage,
    dependencyPrecision: depPrecision,
    dependencyRecall: depRecall,
    dependencyF1: depF1,
    falseCommitmentRate,
    unsupportedOwnerRate,
    unsupportedDateRate,
    evidenceProvenanceRate,
    ambiguityAccuracy,
    ambiguityPrecision,
    ambiguityRecall,
    ambiguityF1,
    correctlyFlaggedAmbiguityCount,
    missedAmbiguityCount,
    incorrectlyFlaggedAmbiguityCount,
  };
}

export interface RunBenchmarkOptions {
  adapterName?: string;
  adapterVersion?: string;
  timestamp?: string;
  allowUnassignedMilestones?: boolean;
}

/**
 * Runs the model-independent evaluation harness against a gold dataset and an extraction adapter.
 */
export async function runBenchmark(
  dataset: GoldBenchmarkDataset,
  adapter: IExtractionAdapter,
  options?: RunBenchmarkOptions
): Promise<BenchmarkReport> {
  const adapterName = options?.adapterName ?? "ExtractionAdapter";
  const adapterVersion = options?.adapterVersion ?? "1.0.0";
  const evaluationTimestamp =
    options?.timestamp ?? new Date().toISOString();

  const perExampleResults: BenchmarkExampleResult[] = [];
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

  for (const example of dataset.examples) {
    // Run pipeline for example
    const pipelineResult = await runMeetingPipeline({
      meeting: example.meeting,
      teamDirectory: example.teamDirectory,
      projectDirectory: example.projectDirectory,
      extractor: adapter,
      nowIso: evaluationTimestamp,
      allowUnassignedMilestones: options?.allowUnassignedMilestones ?? true,
    });

    const evalRes = evaluateExample(example, pipelineResult.proposals);
    perExampleResults.push(evalRes.exampleResult);

    // Track errors
    for (const err of evalRes.exampleResult.errors) {
      errorCounts[err.type] = (errorCounts[err.type] ?? 0) + 1;
    }

    // Accumulate global stats
    accumulateStats(
      globalStats,
      evalRes,
      example.expectedTasks.length,
      pipelineResult.proposals.length
    );

    // Accumulate category stats
    for (const tag of example.tags) {
      if (!categoryStats.has(tag)) {
        categoryStats.set(tag, createEmptyStats());
      }
      accumulateStats(
        categoryStats.get(tag)!,
        evalRes,
        example.expectedTasks.length,
        pipelineResult.proposals.length
      );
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

  return {
    datasetVersion: dataset.version,
    adapterName,
    adapterVersion,
    evaluationTimestamp,
    overallMetrics,
    categoryMetrics,
    perExampleResults,
    errorClassifications: errorCounts,
    unsupportedOrInventedFieldsCount,
  };
}
