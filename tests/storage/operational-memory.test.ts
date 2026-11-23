import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";

describe("OperationalMemory — Storage Repository (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Operational People & Identity Mappings
  // ---------------------------------------------------------------------------
  describe("People & Identity Mappings", () => {
    it("persists and retrieves an operational person with aliases", () => {
      const person = memory.upsertPerson({
        id: "usr-kavya",
        displayName: "Kavya Goel",
        primaryEmail: "kavya@example.com",
        role: "Lead Engineer",
        aliases: ["Kavya", "Kavi"],
      });

      expect(person.id).toBe("usr-kavya");
      expect(person.displayName).toBe("Kavya Goel");
      expect(person.aliases).toEqual(["Kavya", "Kavi"]);

      const retrieved = memory.getPersonById("usr-kavya");
      expect(retrieved).not.toBeNull();
      expect(retrieved?.primaryEmail).toBe("kavya@example.com");
    });

    it("stores and retrieves explicit identity mappings", () => {
      memory.upsertPerson({
        id: "usr-kavya",
        displayName: "Kavya Goel",
        primaryEmail: "kavya@example.com",
        aliases: ["Kavya"],
      });

      const map = memory.addIdentityMapping({
        rawMention: "kavi-slack",
        canonicalPersonId: "usr-kavya",
        source: "MANUAL",
        confidence: 1.0,
      });

      expect(map.rawMention).toBe("kavi-slack");

      const retrieved = memory.getIdentityMapping("kavi-slack");
      expect(retrieved?.canonicalPersonId).toBe("usr-kavya");
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Operational Projects
  // ---------------------------------------------------------------------------
  describe("Projects & Goals", () => {
    it("persists and retrieves operational projects", () => {
      memory.upsertProject({
        id: "proj-core-v1",
        name: "Core Ops Brain V1",
        code: "CORE",
        description: "Autonomous operational intelligence",
        aliases: ["Core", "Ops Engine"],
      });

      const project = memory.getProjectById("proj-core-v1");
      expect(project?.name).toBe("Core Ops Brain V1");
      expect(project?.code).toBe("CORE");
      expect(project?.aliases).toContain("Ops Engine");
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Canonical Tasks & Links
  // ---------------------------------------------------------------------------
  describe("Canonical Tasks & Links", () => {
    it("upserts canonical task and links meeting proposal", () => {
      const task = memory.upsertCanonicalTask({
        id: "ctask-101",
        title: "Deploy database migration runner",
        normalizedTitle: "deploy database migration runner",
        status: "PROPOSED",
        priority: "HIGH",
        primaryOwnerId: "usr-kavya",
        projectId: "proj-core-v1",
        dueDate: "2026-12-01",
        firstObservedMeetingId: "meet-1",
        lastObservedMeetingId: "meet-1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        canonicalFingerprint: "fingerprint-101",
      });

      expect(task.id).toBe("ctask-101");
      expect(task.version).toBe(1);

      memory.recordProposalCanonicalLink({
        proposalId: "PROP-1",
        meetingId: "meet-1",
        canonicalTaskId: "ctask-101",
        matchType: "NEW_TASK",
        confidence: 1.0,
        createdAt: "2026-11-20T10:00:00Z",
      });

      const linkedId = memory.getCanonicalTaskIdForProposal("PROP-1", "meet-1");
      expect(linkedId).toBe("ctask-101");

      const byFingerprint = memory.findCanonicalTaskByFingerprint("fingerprint-101");
      expect(byFingerprint?.id).toBe("ctask-101");
    });

    it("records and queries task change history", () => {
      memory.upsertCanonicalTask({
        id: "ctask-102",
        title: "Setup Slack integration",
        normalizedTitle: "setup slack integration",
        status: "PROPOSED",
        firstObservedMeetingId: "meet-1",
        lastObservedMeetingId: "meet-1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        canonicalFingerprint: "fp-102",
      });

      memory.recordTaskChange({
        taskId: "ctask-102",
        changeType: "STATUS_CHANGE",
        fieldName: "status",
        oldValue: "PROPOSED",
        newValue: "APPROVED",
        sourceMeetingId: "meet-1",
        evidenceQuote: "Kavya approved setup",
        actorType: "HUMAN",
        actorId: "usr-kavya",
        createdAt: "2026-11-20T10:05:00Z",
      });

      const history = memory.getTaskHistory("ctask-102");
      expect(history.length).toBe(1);
      expect(history[0].changeType).toBe("STATUS_CHANGE");
      expect(history[0].newValue).toBe("APPROVED");
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Cross-Meeting Dependency Persistence
  // ---------------------------------------------------------------------------
  describe("Persistent Dependencies", () => {
    it("persists cross-meeting dependency edges", () => {
      memory.upsertCanonicalTask({
        id: "ctask-a",
        title: "Task A",
        normalizedTitle: "task a",
        firstObservedMeetingId: "meet-1",
        lastObservedMeetingId: "meet-1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        canonicalFingerprint: "fp-a",
      });
      memory.upsertCanonicalTask({
        id: "ctask-b",
        title: "Task B",
        normalizedTitle: "task b",
        firstObservedMeetingId: "meet-2",
        lastObservedMeetingId: "meet-2",
        firstObservedAt: "2026-11-22T10:00:00Z",
        lastObservedAt: "2026-11-22T10:00:00Z",
        canonicalFingerprint: "fp-b",
      });

      memory.addDependencyEdge({
        id: "dep-a-b",
        prerequisiteTaskId: "ctask-a",
        dependentTaskId: "ctask-b",
        relationshipType: "DEPENDS_ON",
        sourceMeetingId: "meet-2",
        evidenceQuote: "Task B depends on Task A from previous sync",
        status: "ACTIVE",
        confidence: 1.0,
        createdAt: "2026-11-22T10:05:00Z",
        updatedAt: "2026-11-22T10:05:00Z",
      });

      const prereqs = memory.getPrerequisitesForTask("ctask-b");
      expect(prereqs.length).toBe(1);
      expect(prereqs[0].prerequisiteTaskId).toBe("ctask-a");

      const dependents = memory.getDependentsForTask("ctask-a");
      expect(dependents.length).toBe(1);
      expect(dependents[0].dependentTaskId).toBe("ctask-b");
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Decisions & Conflicts
  // ---------------------------------------------------------------------------
  describe("Decisions", () => {
    it("persists decisions and supersession links", () => {
      memory.upsertDecision({
        id: "dec-1",
        decisionText: "Target launch in December 2026",
        normalizedText: "target launch december 2026",
        status: "ACTIVE",
        sourceMeetingId: "meet-1",
        evidenceQuote: "We agreed on Dec 2026 launch",
      });

      const d1 = memory.getDecisionById("dec-1");
      expect(d1?.status).toBe("ACTIVE");

      memory.upsertDecision({
        id: "dec-2",
        decisionText: "Move launch to January 2027",
        normalizedText: "move launch january 2027",
        status: "ACTIVE",
        sourceMeetingId: "meet-2",
        evidenceQuote: "Decided to move launch to January",
        conflictWithId: "dec-1",
      });

      const d2 = memory.getDecisionById("dec-2");
      expect(d2?.conflictWithId).toBe("dec-1");
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Persistence across DB close and reopen
  // ---------------------------------------------------------------------------
  describe("Restart Durability", () => {
    it("survives engine close and reopen from disk file", () => {
      const tempDir = path.resolve(process.cwd(), "tests/.temp-memory-restart");
      const testDbPath = path.join(tempDir, "operational-memory.sqlite");

      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }

      const engine1 = createStorageEngine({ dbPath: testDbPath });
      const mem1 = new OperationalMemory(engine1);

      mem1.upsertPerson({
        id: "usr-persisted",
        displayName: "Persistent Engineer",
        primaryEmail: "persisted@example.com",
      });

      mem1.upsertCanonicalTask({
        id: "ctask-persisted",
        title: "Persistent task across restarts",
        normalizedTitle: "persistent task across restarts",
        firstObservedMeetingId: "meet-1",
        lastObservedMeetingId: "meet-1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        canonicalFingerprint: "fp-persisted",
      });

      engine1.close();

      // Reopen in fresh instance
      const engine2 = createStorageEngine({ dbPath: testDbPath });
      const mem2 = new OperationalMemory(engine2);

      const person = mem2.getPersonById("usr-persisted");
      expect(person).not.toBeNull();
      expect(person?.displayName).toBe("Persistent Engineer");

      const task = mem2.getCanonicalTaskById("ctask-persisted");
      expect(task).not.toBeNull();
      expect(task?.title).toBe("Persistent task across restarts");

      engine2.close();
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore windows lock
      }
    });
  });
});
