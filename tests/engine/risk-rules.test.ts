import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { PersistentDependencyGraph } from "../../src/graph/persistent-dependency-graph.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import type { CanonicalTask, OperationalDecision } from "../../src/contracts/operational-memory.js";
import type { CanonicalGoal } from "../../src/contracts/risk-engine.js";

describe("Operational Risk Detection Rules (TASK-M2.2)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let riskRepo: RiskRepository;
  let depGraph: PersistentDependencyGraph;
  let riskEngine: OperationalRiskEngine;

  const nowIso = "2026-11-20T10:00:00.000Z";

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    depGraph = new PersistentDependencyGraph(memory);
    riskEngine = new OperationalRiskEngine(memory, riskRepo);

    // Seed people
    memory.upsertPerson({ id: "usr-maya", displayName: "Maya Patel", primaryEmail: "maya@example.com", aliases: ["Maya"] });
    memory.upsertPerson({ id: "usr-leo", displayName: "Leo Chen", primaryEmail: "leo@example.com", aliases: ["Leo"] });
    memory.upsertPerson({ id: "usr-sarah", displayName: "Sarah Jenkins", primaryEmail: "sarah@example.com", aliases: ["Sarah"] });

    // Seed project
    memory.upsertProject({ id: "proj-holiday", name: "Q4 Holiday Bundle Launch", aliases: ["Holiday Bundle"] });
  });

  afterEach(() => {
    if (storage.isOpen) storage.close();
  });

  function makeTask(overrides: Partial<CanonicalTask> = {}): CanonicalTask {
    const id = overrides.id ?? `ctask-${Math.random().toString(36).slice(2, 8)}`;
    return {
      id,
      title: overrides.title ?? "Sample operational task",
      normalizedTitle: (overrides.title ?? "Sample operational task").toLowerCase(),
      description: overrides.description ?? null,
      status: overrides.status ?? "IN_PROGRESS",
      priority: overrides.priority ?? "MEDIUM",
      primaryOwnerId: overrides.primaryOwnerId !== undefined ? overrides.primaryOwnerId : "usr-leo",
      coOwnerIds: overrides.coOwnerIds ?? [],
      projectId: overrides.projectId ?? "proj-holiday",
      dueDate: overrides.dueDate ?? "2026-11-25",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: overrides.lastObservedMeetingId ?? "meet-1",
      firstObservedAt: overrides.firstObservedAt ?? "2026-11-10T10:00:00Z",
      lastObservedAt: overrides.lastObservedAt ?? "2026-11-10T10:00:00Z",
      canonicalFingerprint: `fp-${id}`,
      version: 1,
      reviewStatus: "APPROVED",
      createdAt: overrides.firstObservedAt ?? "2026-11-10T10:00:00Z",
      updatedAt: overrides.lastObservedAt ?? "2026-11-10T10:00:00Z",
      supersededByTaskId: null,
    };
  }

  // 1. OVERDUE COMMITMENTS
  describe("A. Overdue Commitments", () => {
    it("flags incomplete tasks past due date as overdue with severity scaling", () => {
      // 1 day overdue
      const task1 = makeTask({ id: "t1", title: "Task 1 day overdue", dueDate: "2026-11-19" });
      // 8 days overdue
      const task2 = makeTask({ id: "t2", title: "Task 8 days overdue", dueDate: "2026-11-12" });
      // Completed task past due date (must NOT be flagged)
      const task3 = makeTask({ id: "t3", title: "Completed task", dueDate: "2026-11-15", status: "COMPLETED" });

      memory.upsertCanonicalTask(task1);
      memory.upsertCanonicalTask(task2);
      memory.upsertCanonicalTask(task3);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const overdueRisks = res.activeRisks.filter((r) => r.riskType === "OVERDUE_COMMITMENT");

      expect(overdueRisks).toHaveLength(2);
      expect(overdueRisks.some((r) => r.entityId === "t3")).toBe(false);

      const r1 = overdueRisks.find((r) => r.entityId === "t1");
      const r2 = overdueRisks.find((r) => r.entityId === "t2");

      expect(r1?.severity).toBe("HIGH");
      expect(r2?.severity).toBe("CRITICAL");
    });
  });

  // 2. DEADLINE RISK
  describe("B. Deadline Risk", () => {
    it("flags upcoming deadlines within configurable warning windows", () => {
      // Due in 12 hours (within 24h)
      const task24h = makeTask({ id: "t-24h", title: "Due in 12 hours", dueDate: "2026-11-20T22:00:00Z" });
      // Due in 2 days (within 3d)
      const task2d = makeTask({ id: "t-2d", title: "Due in 2 days", dueDate: "2026-11-22" });
      // Due in 5 days (within 7d)
      const task5d = makeTask({ id: "t-5d", title: "Due in 5 days", dueDate: "2026-11-25" });

      memory.upsertCanonicalTask(task24h);
      memory.upsertCanonicalTask(task2d);
      memory.upsertCanonicalTask(task5d);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const deadlineRisks = res.activeRisks.filter((r) => r.riskType === "DEADLINE_RISK");

      expect(deadlineRisks).toHaveLength(3);
      expect(deadlineRisks.find((r) => r.entityId === "t-24h")?.severity).toBe("HIGH");
      expect(deadlineRisks.find((r) => r.entityId === "t-2d")?.severity).toBe("MEDIUM");
      expect(deadlineRisks.find((r) => r.entityId === "t-5d")?.severity).toBe("LOW");
    });
  });

  // 3. BLOCKED TASKS & CASCADES
  describe("C & D. Blocked Tasks and Cascades", () => {
    it("detects explicit and inferred blockers and aggregates root-cause cascades", () => {
      // Root blocker
      const rootBlocker = makeTask({
        id: "t-root",
        title: "ShipBob Warehouse 3PL Contract",
        status: "BLOCKED",
        primaryOwnerId: "usr-leo",
        dueDate: "2026-11-21",
      });

      // Downstream task 1
      const downstream1 = makeTask({
        id: "t-down-1",
        title: "Receive raw packaging components",
        primaryOwnerId: "usr-sarah",
      });

      // Downstream task 2
      const downstream2 = makeTask({
        id: "t-down-2",
        title: "Assemble product bundles",
        primaryOwnerId: "usr-maya",
      });

      memory.upsertCanonicalTask(rootBlocker);
      memory.upsertCanonicalTask(downstream1);
      memory.upsertCanonicalTask(downstream2);

      // Add dependencies
      depGraph.addDependency({
        prerequisiteTaskId: "t-root",
        dependentTaskId: "t-down-1",
        relationshipType: "BLOCKS",
        sourceMeetingId: "meet-1",
      });
      depGraph.addDependency({
        prerequisiteTaskId: "t-down-1",
        dependentTaskId: "t-down-2",
        relationshipType: "BLOCKS",
        sourceMeetingId: "meet-1",
      });

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });

      // Blocker risk detected for root and inferred for down-1
      const blockerRisks = res.activeRisks.filter((r) => r.riskType === "BLOCKED_TASK");
      expect(blockerRisks.length).toBeGreaterThanOrEqual(1);

      // Blocker cascade detected for root because it affects 2 downstream tasks
      const cascadeRisks = res.activeRisks.filter((r) => r.riskType === "BLOCKER_CASCADE");
      expect(cascadeRisks).toHaveLength(1);
      expect(cascadeRisks[0].entityId).toBe("t-root");
      expect(cascadeRisks[0].affectedTaskIds).toContain("t-down-1");
      expect(cascadeRisks[0].affectedTaskIds).toContain("t-down-2");
    });
  });

  // 4. STALE COMMITMENTS
  describe("E. Stale Commitments", () => {
    it("detects tasks with prolonged lack of operational updates", () => {
      const staleTask = makeTask({
        id: "t-stale",
        title: "Update compliance guidelines",
        lastObservedAt: "2026-11-01T10:00:00Z", // 19 days ago
      });

      const activeTask = makeTask({
        id: "t-active",
        title: "Daily customer check-in",
        lastObservedAt: "2026-11-19T10:00:00Z", // 1 day ago
      });

      memory.upsertCanonicalTask(staleTask);
      memory.upsertCanonicalTask(activeTask);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const staleRisks = res.activeRisks.filter((r) => r.riskType === "STALE_COMMITMENT");

      expect(staleRisks).toHaveLength(1);
      expect(staleRisks[0].entityId).toBe("t-stale");
      expect(staleRisks[0].confidence).toBe("MEDIUM");
    });
  });

  // 5. OWNERSHIP GAPS
  describe("F. Ownership Gaps", () => {
    it("flags active deliverables with no individual accountable owner", () => {
      const unownedTask = makeTask({
        id: "t-unowned",
        title: "Order custom ribbons from local supplier",
        primaryOwnerId: null,
        dueDate: "2026-11-22",
      });

      memory.upsertCanonicalTask(unownedTask);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const unownedRisks = res.activeRisks.filter((r) => r.riskType === "UNOWNED_WORK");

      expect(unownedRisks).toHaveLength(1);
      expect(unownedRisks[0].entityId).toBe("t-unowned");
      expect(unownedRisks[0].severity).toBe("CRITICAL"); // due in 2 days
    });
  });

  // 6. DECISION CONFLICTS
  describe("G. Decision Conflicts", () => {
    it("detects contradictory decisions and active tasks referencing superseded decisions", () => {
      const dec1: OperationalDecision = {
        id: "dec-1",
        decisionText: "Target launch date is set for December 15, 2026",
        normalizedText: "target launch date set december 15 2026",
        decisionDate: "2026-11-10",
        projectId: "proj-holiday",
        decisionMakerIds: ["usr-maya"],
        sourceMeetingId: "meet-1",
        evidenceQuote: "Agreed launch is December 15.",
        status: "SUPERSEDED",
        supersededById: "dec-2",
        conflictWithId: null,
        confidence: 1.0,
        createdAt: "2026-11-10T10:00:00Z",
        updatedAt: "2026-11-17T10:00:00Z",
      };

      const dec2: OperationalDecision = {
        id: "dec-2",
        decisionText: "Move target launch date to January 10, 2027 instead of December",
        normalizedText: "move target launch date january 10 2027 instead december",
        decisionDate: "2026-11-17",
        projectId: "proj-holiday",
        decisionMakerIds: ["usr-maya"],
        sourceMeetingId: "meet-2",
        evidenceQuote: "Launch target moved to January 10, 2027 instead of December.",
        status: "ACTIVE",
        supersededById: null,
        conflictWithId: "dec-1",
        confidence: 1.0,
        createdAt: "2026-11-17T10:00:00Z",
        updatedAt: "2026-11-17T10:00:00Z",
      };

      memory.upsertDecision(dec1);
      memory.upsertDecision(dec2);

      // Task mentioning December launch
      const task = makeTask({
        id: "t-dec-launch",
        title: "Prepare email blast for December launch target",
        projectId: "proj-holiday",
      });
      memory.upsertCanonicalTask(task);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const decRisks = res.activeRisks.filter((r) => r.riskType === "DECISION_CONFLICT");

      expect(decRisks.length).toBeGreaterThanOrEqual(1);
    });
  });

  // 7. GOAL DRIFT
  describe("H. Strategic Goal Drift", () => {
    it("flags goals with no tasks and goals with blocked deliverables", () => {
      const goal1: CanonicalGoal = {
        id: "goal-empty",
        title: "Expand to European Market in Q1",
        description: null,
        projectId: "proj-holiday",
        targetDate: "2027-03-31",
        status: "ON_TRACK",
        primaryOwnerId: "usr-maya",
        evidenceQuote: null,
        sourceMeetingId: "meet-1",
        createdAt: "2026-11-10T10:00:00Z",
        updatedAt: "2026-11-10T10:00:00Z",
      };

      const goal2: CanonicalGoal = {
        id: "goal-blocked",
        title: "Ship Holiday Bundle on Time",
        description: null,
        projectId: "proj-holiday",
        targetDate: "2026-12-15",
        status: "ON_TRACK",
        primaryOwnerId: "usr-leo",
        evidenceQuote: null,
        sourceMeetingId: "meet-1",
        createdAt: "2026-11-10T10:00:00Z",
        updatedAt: "2026-11-10T10:00:00Z",
      };

      riskRepo.upsertGoal(goal1);
      riskRepo.upsertGoal(goal2);

      const blockedTask = makeTask({ id: "t-blocked-goal", title: "Glass bottle procurement", status: "BLOCKED" });
      memory.upsertCanonicalTask(blockedTask);

      riskRepo.linkTaskToGoal({
        id: "l1",
        goalId: "goal-blocked",
        taskId: "t-blocked-goal",
        contributionType: "DIRECT",
        createdAt: "2026-11-10T10:00:00Z",
      });

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const goalRisks = res.activeRisks.filter((r) => r.riskType === "GOAL_DRIFT");

      expect(goalRisks.some((r) => r.entityId === "goal-empty")).toBe(true);
      expect(goalRisks.some((r) => r.entityId === "goal-blocked" && r.severity === "CRITICAL")).toBe(true);
    });
  });

  // 8. WORKLOAD COLLISION
  describe("I. Workload Collision", () => {
    it("detects when a teammate has 3+ concurrent deliverables with overlapping deadlines", () => {
      // 3 tasks due within 3 days assigned to Leo
      const t1 = makeTask({ id: "wl-1", primaryOwnerId: "usr-leo", dueDate: "2026-11-21" });
      const t2 = makeTask({ id: "wl-2", primaryOwnerId: "usr-leo", dueDate: "2026-11-22" });
      const t3 = makeTask({ id: "wl-3", primaryOwnerId: "usr-leo", dueDate: "2026-11-23" });

      memory.upsertCanonicalTask(t1);
      memory.upsertCanonicalTask(t2);
      memory.upsertCanonicalTask(t3);

      const res = riskEngine.evaluateRisks({ asOfDate: nowIso });
      const wlRisks = res.activeRisks.filter((r) => r.riskType === "WORKLOAD_COLLISION");

      expect(wlRisks).toHaveLength(1);
      expect(wlRisks[0].entityId).toBe("usr-leo");
    });
  });
});
