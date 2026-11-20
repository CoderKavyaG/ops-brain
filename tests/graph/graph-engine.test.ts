import { describe, it, expect } from "vitest";
import {
  buildAndValidateDependencyGraph,
  resolveTaskReference,
  type TaskReferenceTarget,
  type TaskDependencyDeclaration,
} from "../../src/graph/index.js";

describe("Milestone 3 & 3.1: Deterministic Dependency Graph Engine & Integrity Audit", () => {
  const sampleBatch: TaskReferenceTarget[] = [
    { id: "TASK-1", tempId: "T1", title: "Setup Database Schema", aliases: ["db setup"] },
    { id: "TASK-2", tempId: "T2", title: "Implement Auth Service", aliases: ["auth api"] },
    { id: "TASK-3", tempId: "T3", title: "Build Frontend Dashboard", aliases: ["dashboard"] },
    { id: "TASK-4", tempId: "T4", title: "Write Documentation", aliases: ["docs"] },
  ];

  describe("Task Reference Resolution", () => {
    it("Test 4: resolves by exact temporary reference (e.g., T1, T2)", () => {
      const res = resolveTaskReference(
        "TASK-2",
        "T1",
        "DEPENDS_ON",
        "Auth depends on DB",
        sampleBatch
      );
      expect(res.resolutionStatus).toBe("RESOLVED");
      expect(res.targetTaskId).toBe("TASK-1");
      expect(res.isSelfReference).toBe(false);
    });

    it("Test 5: resolves by exact normalized task title and alias", () => {
      // Exact title with surrounding whitespace and case variation
      const resTitle = resolveTaskReference(
        "TASK-3",
        "  setup database schema  ",
        "DEPENDS_ON",
        "Dashboard needs DB",
        sampleBatch
      );
      expect(resTitle.resolutionStatus).toBe("RESOLVED");
      expect(resTitle.targetTaskId).toBe("TASK-1");

      // Exact alias
      const resAlias = resolveTaskReference(
        "TASK-3",
        "auth api",
        "DEPENDS_ON",
        "Dashboard needs auth",
        sampleBatch
      );
      expect(resAlias.resolutionStatus).toBe("RESOLVED");
      expect(resAlias.targetTaskId).toBe("TASK-2");
    });

    it("Test 6: returns UNRESOLVED for unknown references without fuzzy guessing", () => {
      const res = resolveTaskReference(
        "TASK-1",
        "Deploy to Kubernetes",
        "DEPENDS_ON",
        "deploy first",
        sampleBatch
      );
      expect(res.resolutionStatus).toBe("UNRESOLVED");
      expect(res.targetTaskId).toBeNull();
      expect(res.rejectionReason).toContain("No task matching reference");
    });

    it("Test 7: returns AMBIGUOUS when duplicate task titles exist", () => {
      const batchWithDuplicates: TaskReferenceTarget[] = [
        { id: "TASK-A", title: "Run Migrations" },
        { id: "TASK-B", title: "Run Migrations" },
      ];

      const res = resolveTaskReference(
        "TASK-C",
        "Run Migrations",
        "DEPENDS_ON",
        "wait for migrations",
        batchWithDuplicates
      );
      expect(res.resolutionStatus).toBe("AMBIGUOUS");
      expect(res.targetTaskId).toBeNull();
      expect(res.candidateTaskIds).toEqual(["TASK-A", "TASK-B"]);
    });

    it("Test 8: detects self-dependency when a task references its own tempId or title", () => {
      const res = resolveTaskReference(
        "TASK-1",
        "T1",
        "DEPENDS_ON",
        "Self wait",
        sampleBatch
      );
      expect(res.resolutionStatus).toBe("RESOLVED");
      expect(res.targetTaskId).toBe("TASK-1");
      expect(res.isSelfReference).toBe(true);
      expect(res.rejectionReason).toContain("Self-dependency detected");
    });

    it("Audit Test 6: multiple matching fields on the same task count as exactly one match", () => {
      // Task where title and alias are identical or match the reference
      const batchWithDualMatch: TaskReferenceTarget[] = [
        { id: "TASK-X", title: "Billing Sync", aliases: ["Billing Sync", "billing"] },
      ];

      const res = resolveTaskReference(
        "TASK-Y",
        "billing sync",
        "DEPENDS_ON",
        "sync billing first",
        batchWithDualMatch
      );
      expect(res.resolutionStatus).toBe("RESOLVED");
      expect(res.targetTaskId).toBe("TASK-X");
      expect(res.candidateTaskIds).toEqual(["TASK-X"]);
    });
  });

  describe("Graph Construction & Edge Normalization", () => {
    it("Test 1: builds valid A -> B -> C dependency chain", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "T1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "Auth depends on DB",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "T2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "Dashboard depends on Auth",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.isValid).toBe(true);
      expect(result.isApprovalReady).toBe(true);
      expect(result.isStructurallyAcyclic).toBe(true);
      expect(result.hasCycles).toBe(false);
      expect(result.edges).toHaveLength(2);

      const edge1 = result.edges.find(
        (e) => e.prerequisiteTaskId === "TASK-1" && e.dependentTaskId === "TASK-2"
      );
      const edge2 = result.edges.find(
        (e) => e.prerequisiteTaskId === "TASK-2" && e.dependentTaskId === "TASK-3"
      );
      expect(edge1).toBeDefined();
      expect(edge2).toBeDefined();

      expect(result.topologicalOrder).not.toBeNull();
      const order = result.topologicalOrder!;
      expect(order.indexOf("TASK-1")).toBeLessThan(order.indexOf("TASK-2"));
      expect(order.indexOf("TASK-2")).toBeLessThan(order.indexOf("TASK-3"));
    });

    it("Test 2: normalizes equivalent DEPENDS_ON and BLOCKS statements to the same canonical edge", () => {
      const declDepends: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "TASK-2 depends on TASK-1",
        },
      ];
      const resDepends = buildAndValidateDependencyGraph(sampleBatch, declDepends);

      const declBlocks: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "BLOCKS",
          evidenceQuote: "TASK-1 blocks TASK-2",
        },
      ];
      const resBlocks = buildAndValidateDependencyGraph(sampleBatch, declBlocks);

      expect(resDepends.edges[0].prerequisiteTaskId).toBe(
        resBlocks.edges[0].prerequisiteTaskId
      );
      expect(resDepends.edges[0].dependentTaskId).toBe(
        resBlocks.edges[0].dependentTaskId
      );
      expect(resDepends.edges[0].prerequisiteTaskId).toBe("TASK-1");
      expect(resDepends.edges[0].dependentTaskId).toBe("TASK-2");
    });

    it("Test 3 & Audit Test 10: RELATED_TO relationships create zero execution edges and graph remains approval-ready", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "RELATED_TO",
          evidenceQuote: "DB is related to Auth architecture",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.isApprovalReady).toBe(true);
      expect(result.isStructurallyAcyclic).toBe(true);
      expect(result.edges).toHaveLength(0); // Zero execution edges
      expect(result.informationalRelationships).toHaveLength(1);
      expect(result.informationalRelationships[0]).toEqual({
        sourceTaskId: "TASK-1",
        targetTaskId: "TASK-2",
        evidenceQuote: "DB is related to Auth architecture",
      });
      expect(result.isolatedTaskIds).toContain("TASK-1");
      expect(result.isolatedTaskIds).toContain("TASK-2");
    });

    it("Test 13: deduplicates duplicate execution edges while aggregating source evidence", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "Statement 1: Auth needs DB",
        },
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "BLOCKS",
          evidenceQuote: "Statement 2: DB blocks Auth",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.edges).toHaveLength(1);
      expect(result.edges[0].declarations).toHaveLength(2);
      const dupWarning = result.issues.find((i) => i.type === "DUPLICATE_EDGE");
      expect(dupWarning).toBeDefined();
      expect(dupWarning?.severity).toBe("WARNING");
    });
  });

  describe("Graph Integrity Audit: Validity vs Approval Readiness", () => {
    it("Audit Test 1: self-loop A -> A fails acyclicity and approval readiness", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "self wait",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.isStructurallyAcyclic).toBe(false);
      expect(result.isApprovalReady).toBe(false);
      expect(result.isValid).toBe(false);
      expect(result.topologicalOrder).toBeNull();
      const issue = result.issues.find((i) => i.type === "SELF_DEPENDENCY");
      expect(issue).toBeDefined();
    });

    it("Audit Test 2: unresolved dependency in an acyclic graph preserves structural acyclicity but fails approval readiness", () => {
      // TASK-2 depends on a non-existent task
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "Non Existent Task",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "wait for missing",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      // It has no cycles:
      expect(result.isStructurallyAcyclic).toBe(true);
      expect(result.hasCycles).toBe(false);
      // But it MUST NOT be approval ready:
      expect(result.isApprovalReady).toBe(false);
      expect(result.isValid).toBe(false);
      const issue = result.issues.find((i) => i.type === "UNRESOLVED_REFERENCE");
      expect(issue).toBeDefined();
      expect(issue?.severity).toBe("ERROR");
    });

    it("Audit Test 3: ambiguous dependency in an acyclic graph fails approval readiness", () => {
      const batchWithAmbiguity: TaskReferenceTarget[] = [
        { id: "TASK-1", title: "Review PR" },
        { id: "TASK-2", title: "Review PR" },
        { id: "TASK-3", title: "Deploy" },
      ];

      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-3",
          rawReference: "Review PR",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "deploy after review",
        },
      ];

      const result = buildAndValidateDependencyGraph(batchWithAmbiguity, decls);
      expect(result.isStructurallyAcyclic).toBe(true);
      expect(result.isApprovalReady).toBe(false);
      expect(result.isValid).toBe(false);
      const issue = result.issues.find((i) => i.type === "AMBIGUOUS_REFERENCE");
      expect(issue).toBeDefined();
      expect(issue?.taskIds).toContain("TASK-1");
      expect(issue?.taskIds).toContain("TASK-2");
    });

    it("Audit Test 4: duplicate permanent IDs fail approval readiness", () => {
      const batchDuplicateIds: TaskReferenceTarget[] = [
        { id: "TASK-1", title: "Task 1" },
        { id: "TASK-1", title: "Duplicate Task 1" },
      ];

      const result = buildAndValidateDependencyGraph(batchDuplicateIds, []);
      expect(result.isApprovalReady).toBe(false);
      const issue = result.issues.find((i) => i.type === "DUPLICATE_TASK_ID");
      expect(issue).toBeDefined();
    });

    it("Audit Test 5: duplicate temporary IDs fail approval readiness", () => {
      const batchDuplicateTempIds: TaskReferenceTarget[] = [
        { id: "TASK-1", tempId: "T1", title: "Task 1" },
        { id: "TASK-2", tempId: "T1", title: "Task 2" },
      ];

      const result = buildAndValidateDependencyGraph(batchDuplicateTempIds, []);
      expect(result.isApprovalReady).toBe(false);
      const issue = result.issues.find((i) => i.type === "DUPLICATE_TEMP_ID");
      expect(issue).toBeDefined();
      expect(issue?.taskIds).toEqual(["TASK-1", "TASK-2"]);
    });
  });

  describe("Cycle Detection Precision & Subgraph Isolation", () => {
    it("Test 9: detects a simple two-node cycle (A -> B -> A)", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 depends on 1",
        },
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "1 depends on 2",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.hasCycles).toBe(true);
      expect(result.isStructurallyAcyclic).toBe(false);
      expect(result.isApprovalReady).toBe(false);
      expect(result.cycleTaskIds).toContain("TASK-1");
      expect(result.cycleTaskIds).toContain("TASK-2");
      expect(result.topologicalOrder).toBeNull();
    });

    it("Test 10: detects a three-node cycle (A -> B -> C -> A)", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 needs 1",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "3 needs 2",
        },
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-3",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "1 needs 3",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.hasCycles).toBe(true);
      expect(result.isStructurallyAcyclic).toBe(false);
      expect(result.cycleTaskIds).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
      expect(result.topologicalOrder).toBeNull();
    });

    it("Test 11: detects multiple independent cycles cleanly", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 needs 1",
        },
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "1 needs 2",
        },
        {
          declaringTaskId: "TASK-4",
          rawReference: "TASK-3",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "4 needs 3",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "TASK-4",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "3 needs 4",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.hasCycles).toBe(true);
      expect(result.cyclePaths).toHaveLength(2);
      expect(result.cycleTaskIds).toEqual(["TASK-1", "TASK-2", "TASK-3", "TASK-4"]);
    });

    it("Audit Test 7 & Test 12: cycle with upstream and downstream tasks isolates cycle participants strictly", () => {
      // Upstream: TASK-1 -> Cycle: (TASK-2 <-> TASK-3) -> Downstream: TASK-4
      // 1 -> 2
      // 2 -> 3
      // 3 -> 2
      // 3 -> 4
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON", // Edge: 1 -> 2
          evidenceQuote: "2 needs 1",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON", // Edge: 2 -> 3
          evidenceQuote: "3 needs 2",
        },
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-3",
          relationshipType: "DEPENDS_ON", // Edge: 3 -> 2 (Cycle 2 <-> 3)
          evidenceQuote: "2 needs 3",
        },
        {
          declaringTaskId: "TASK-4",
          rawReference: "TASK-3",
          relationshipType: "DEPENDS_ON", // Edge: 3 -> 4
          evidenceQuote: "4 needs 3",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.hasCycles).toBe(true);
      // Only TASK-2 and TASK-3 are in the cycle!
      expect(result.cycleTaskIds).toEqual(["TASK-2", "TASK-3"]);
      // Upstream TASK-1 and Downstream TASK-4 must NOT be marked as cycle participants
      expect(result.cycleTaskIds).not.toContain("TASK-1");
      expect(result.cycleTaskIds).not.toContain("TASK-4");
      expect(result.topologicalOrder).toBeNull();
    });

    it("Test 15: cyclic graph strictly refuses to produce a complete topological order", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "cycle",
        },
        {
          declaringTaskId: "TASK-1",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "cycle",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.topologicalOrder).toBeNull();
    });
  });

  describe("Order Invariance & Determinism", () => {
    it("Audit Test 8: input task order changed but graph output remains identical", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 needs 1",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "3 needs 2",
        },
      ];

      // Reordered tasks: [TASK-4, TASK-3, TASK-1, TASK-2]
      const reversedBatch = [...sampleBatch].reverse();

      const resOriginal = buildAndValidateDependencyGraph(sampleBatch, decls);
      const resReordered = buildAndValidateDependencyGraph(reversedBatch, decls);

      expect(resOriginal).toEqual(resReordered);
    });

    it("Audit Test 9: input edge declaration order changed but graph output remains identical", () => {
      const declsA: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 needs 1",
        },
        {
          declaringTaskId: "TASK-3",
          rawReference: "TASK-2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "3 needs 2",
        },
      ];

      const declsB: TaskDependencyDeclaration[] = [...declsA].reverse();

      const resA = buildAndValidateDependencyGraph(sampleBatch, declsA);
      const resB = buildAndValidateDependencyGraph(sampleBatch, declsB);

      expect(resA).toEqual(resB);
    });

    it("Test 14: deterministic topological ordering with alphabetical tie-breaking", () => {
      const independentBatch: TaskReferenceTarget[] = [
        { id: "TASK-Z", title: "Task Z" },
        { id: "TASK-A", title: "Task A" },
        { id: "TASK-M", title: "Task M" },
      ];

      const res1 = buildAndValidateDependencyGraph(independentBatch, []);
      const res2 = buildAndValidateDependencyGraph(independentBatch, []);
      expect(res1.topologicalOrder).toEqual(["TASK-A", "TASK-M", "TASK-Z"]);
      expect(res1.topologicalOrder).toEqual(res2.topologicalOrder);
    });

    it("Test 16: disconnected / isolated tasks remain valid", () => {
      const decls: TaskDependencyDeclaration[] = [
        {
          declaringTaskId: "TASK-2",
          rawReference: "TASK-1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "2 needs 1",
        },
      ];

      const result = buildAndValidateDependencyGraph(sampleBatch, decls);
      expect(result.isApprovalReady).toBe(true);
      expect(result.isolatedTaskIds).toEqual(["TASK-3", "TASK-4"]);
      expect(result.topologicalOrder).toHaveLength(4);
    });

    it("Test 17: empty input produces a valid empty graph", () => {
      const result = buildAndValidateDependencyGraph([], []);
      expect(result.isApprovalReady).toBe(true);
      expect(result.isStructurallyAcyclic).toBe(true);
      expect(result.tasks).toEqual([]);
      expect(result.edges).toEqual([]);
      expect(result.topologicalOrder).toEqual([]);
    });

    it("Test 18: graph containing only isolated tasks is valid", () => {
      const isolatedBatch: TaskReferenceTarget[] = [
        { id: "TASK-1", title: "Task 1" },
        { id: "TASK-2", title: "Task 2" },
      ];
      const result = buildAndValidateDependencyGraph(isolatedBatch, []);
      expect(result.isApprovalReady).toBe(true);
      expect(result.isolatedTaskIds).toEqual(["TASK-1", "TASK-2"]);
      expect(result.topologicalOrder).toEqual(["TASK-1", "TASK-2"]);
    });
  });
});
