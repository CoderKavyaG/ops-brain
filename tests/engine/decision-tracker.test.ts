import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { DecisionTracker } from "../../src/engine/decision-tracker.js";

describe("DecisionTracker — Cross-Meeting Decision Tracking (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let tracker: DecisionTracker;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    tracker = new DecisionTracker(memory);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("records a genuine new decision", () => {
    const { decision, evaluation } = tracker.evaluateDecision({
      decisionText: "We will use Composio for Salesforce and Gmail OAuth integrations",
      decisionDate: "2026-09-23",
      sourceMeetingId: "meet-huddle-1",
      evidenceQuote: "Participants resolved OAuth issues by utilizing Composio for Gmail and Salesforce.",
      confidence: 1.0,
    });

    expect(evaluation.outcome).toBe("NEW_DECISION");
    expect(decision.status).toBe("ACTIVE");

    const inMemory = memory.getDecisionById(decision.id);
    expect(inMemory).not.toBeNull();
    expect(inMemory?.decisionText).toContain("Composio");
  });

  it("recognizes repeated decision as CONFIRMED without duplication", () => {
    const d1 = tracker.evaluateDecision({
      decisionText: "Target launch in December 2026",
      sourceMeetingId: "meet-1",
      evidenceQuote: "We agreed on December launch.",
    });

    const d2 = tracker.evaluateDecision({
      decisionText: "Target launch in December 2026",
      sourceMeetingId: "meet-2",
      evidenceQuote: "Reiterating our December launch target.",
    });

    expect(d2.evaluation.outcome).toBe("CONFIRMED");
    expect(d2.evaluation.relatedDecisionId).toBe(d1.decision.id);
  });

  it("detects when a newer decision supersedes a previous one", () => {
    const d1 = tracker.evaluateDecision({
      decisionText: "Target launch date is set for December 2026",
      sourceMeetingId: "meet-1",
      evidenceQuote: "Agreed launch is December 2026.",
    });

    // Meeting 2 moves launch to January
    const d2 = tracker.evaluateDecision({
      decisionText: "Move target launch date to January 2027 instead of December",
      sourceMeetingId: "meet-2",
      evidenceQuote: "We decided to move launch to January 2027 instead of December.",
    });

    expect(d2.evaluation.outcome).toBe("SUPERSEDED");
    expect(d2.decision.conflictWithId).toBe(d1.decision.id);

    // Prior decision in memory should be updated to SUPERSEDED
    const priorInDb = memory.getDecisionById(d1.decision.id);
    expect(priorInDb?.status).toBe("SUPERSEDED");
    expect(priorInDb?.supersededById).toBe(d2.decision.id);
  });
});
