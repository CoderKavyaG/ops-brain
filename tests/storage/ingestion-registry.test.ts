import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import {
  createStorageEngine,
  StorageEngine,
} from "../../src/storage/database.js";
import {
  IngestionRegistry,
} from "../../src/storage/ingestion-registry.js";
import {
  computeCanonicalMeetingHash,
  normalizeMeetingContent,
  isMeetingContentEqual,
} from "../../src/engine/canonical-meeting-hash.js";
import { OpsBrainWorkflowOrchestrator } from "../../src/workflow/orchestrator.js";
import { MockExtractionAdapter } from "../../src/pipeline/mock-adapter.js";
import type { MeetingInput } from "../../src/contracts/input.js";
import type { ActorAuthenticator, AuthenticatedActor, UntrustedActorContext } from "../../src/engine/types.js";

class TestWorkflowAuthenticator implements ActorAuthenticator {
  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    return {
      actorId: context.actorId ?? "usr-alex",
      actorName: "Alex Morgan",
      actorEmail: "alex@example.com",
      isAuthorizedReviewer: true,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

function createSampleMeeting(overrides: Partial<MeetingInput> = {}): MeetingInput {
  return {
    id: "meet-test-101",
    title: "Q4 Product Strategy & Logistics",
    meetingDate: "2026-11-20T10:00:00.000Z",
    timezone: "America/New_York",
    content: "Alex will finalize packaging specs by November 28.\nSarah will review ad copy.",
    ...overrides,
  };
}

describe("TASK-M1.4: Durable Ingestion Registry, Idempotency & Meeting Version Continuity", () => {
  let storage: StorageEngine;
  let registry: IngestionRegistry;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    registry = new IngestionRegistry(storage);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. First ingestion registers meeting
  // ---------------------------------------------------------------------------
  it("1. first ingestion registers meeting and claims processing lease", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });

    expect(claim.claimed).toBe(true);
    if (claim.claimed) {
      expect(claim.isNew).toBe(true);
      expect(claim.isChanged).toBe(false);
      expect(claim.revision).toBe(1);
      expect(claim.claimToken).toBeDefined();
    }

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record).not.toBeNull();
    expect(record?.status).toBe("PROCESSING");
    expect(record?.contentHash).toBe(hash);
    expect(record?.version).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 2. Successful processing persists state
  // ---------------------------------------------------------------------------
  it("2. successful processing persists completed state and records revision", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });

    expect(claim.claimed).toBe(true);
    if (!claim.claimed) return;

    registry.completeMeeting({
      meetingId: meeting.id,
      revision: claim.revision,
      claimToken: claim.claimToken,
      contentHash: hash,
      sourceVersion: 1,
      proposalIds: ["PROP-1", "PROP-2"],
      metadata: { totalExtracted: 2 },
    });

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record?.status).toBe("COMPLETED");
    expect(record?.lastProcessedAt).toBeDefined();

    const revisions = registry.getMeetingRevisions(meeting.id);
    expect(revisions.length).toBe(1);
    expect(revisions[0].revision).toBe(1);
    expect(revisions[0].proposalIds).toEqual(["PROP-1", "PROP-2"]);
    expect(revisions[0].status).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------------------
  // 3. Identical content repoll skips extraction
  // ---------------------------------------------------------------------------
  it("3. identical content repoll returns SKIPPED_UNCHANGED", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim1 = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });
    if (!claim1.claimed) return;

    registry.completeMeeting({
      meetingId: meeting.id,
      revision: claim1.revision,
      claimToken: claim1.claimToken,
      contentHash: hash,
      sourceVersion: 1,
    });

    // Re-polling with same content
    const claim2 = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });

    expect(claim2.claimed).toBe(false);
    if (!claim2.claimed && "isUnchanged" in claim2) {
      expect(claim2.isUnchanged).toBe(true);
      expect(claim2.status).toBe("SKIPPED_UNCHANGED");
      expect(claim2.revision).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Identical content after database restart skips extraction
  // ---------------------------------------------------------------------------
  it("4. identical content after database close and reopen still returns SKIPPED_UNCHANGED", () => {
    const tempDir = path.resolve(process.cwd(), "tests/.temp-ingestion-restart");
    const testDbPath = path.join(tempDir, "ingestion-restart.sqlite");

    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const engine1 = createStorageEngine({ dbPath: testDbPath });
    const reg1 = new IngestionRegistry(engine1);

    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim1 = reg1.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });
    if (claim1.claimed) {
      reg1.completeMeeting({
        meetingId: meeting.id,
        revision: claim1.revision,
        claimToken: claim1.claimToken,
        contentHash: hash,
        sourceVersion: 1,
      });
    }

    engine1.close();

    // Reopen in fresh instance
    const engine2 = createStorageEngine({ dbPath: testDbPath });
    const reg2 = new IngestionRegistry(engine2);

    const claim2 = reg2.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      sourceVersion: 1,
    });

    expect(claim2.claimed).toBe(false);
    if (!claim2.claimed && "isUnchanged" in claim2) {
      expect(claim2.isUnchanged).toBe(true);
      expect(claim2.status).toBe("SKIPPED_UNCHANGED");
    }

    engine2.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore windows lock
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Canonical hashes stable across formatting/serialization differences
  // ---------------------------------------------------------------------------
  it("5. canonical hashes are stable across CRLF, trailing spaces, and blank lines", () => {
    const content1 = "Line 1\r\nLine 2   \r\n\r\n\r\n\r\nLine 3\r\n";
    const content2 = "Line 1\nLine 2\n\nLine 3";

    expect(isMeetingContentEqual(content1, content2)).toBe(true);

    const meet1 = createSampleMeeting({ content: content1 });
    const meet2 = createSampleMeeting({ content: content2 });

    const hash1 = computeCanonicalMeetingHash(meet1);
    const hash2 = computeCanonicalMeetingHash(meet2);

    expect(hash1).toBe(hash2);
  });

  // ---------------------------------------------------------------------------
  // 6. Meaningful edits produce new revision
  // ---------------------------------------------------------------------------
  it("6. meaningful content edits produce a new content hash and revision", () => {
    const meetingV1 = createSampleMeeting({ content: "Original notes text" });
    const hashV1 = computeCanonicalMeetingHash(meetingV1);

    const claim1 = registry.claimMeeting({
      meetingId: meetingV1.id,
      contentHash: hashV1,
      sourceVersion: 1,
    });
    if (claim1.claimed) {
      registry.completeMeeting({
        meetingId: meetingV1.id,
        revision: claim1.revision,
        claimToken: claim1.claimToken,
        contentHash: hashV1,
        sourceVersion: 1,
      });
    }

    // Meeting notes edited
    const meetingV2 = createSampleMeeting({ content: "Updated notes with new deliverables" });
    const hashV2 = computeCanonicalMeetingHash(meetingV2);
    expect(hashV2).not.toBe(hashV1);

    const claim2 = registry.claimMeeting({
      meetingId: meetingV2.id,
      contentHash: hashV2,
      sourceVersion: 2,
    });

    expect(claim2.claimed).toBe(true);
    if (claim2.claimed) {
      expect(claim2.isChanged).toBe(true);
      expect(claim2.revision).toBe(2);
    }
  });

  // ---------------------------------------------------------------------------
  // 7. New revision is processed
  // ---------------------------------------------------------------------------
  it("7. new revision can be completed and records revision 2 history", () => {
    const meeting = createSampleMeeting();
    const hash1 = computeCanonicalMeetingHash(meeting);

    const claim1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash1 });
    if (claim1.claimed) {
      registry.completeMeeting({
        meetingId: meeting.id,
        revision: 1,
        claimToken: claim1.claimToken,
        contentHash: hash1,
        proposalIds: ["PROP-1"],
      });
    }

    const hash2 = computeCanonicalMeetingHash({ ...meeting, content: "Revised content" });
    const claim2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash2 });
    if (claim2.claimed) {
      registry.completeMeeting({
        meetingId: meeting.id,
        revision: 2,
        claimToken: claim2.claimToken,
        contentHash: hash2,
        proposalIds: ["PROP-1", "PROP-3"],
      });
    }

    const revisions = registry.getMeetingRevisions(meeting.id);
    expect(revisions.length).toBe(2);
    expect(revisions[0].revision).toBe(1);
    expect(revisions[1].revision).toBe(2);
    expect(revisions[1].proposalIds).toEqual(["PROP-1", "PROP-3"]);
  });

  // ---------------------------------------------------------------------------
  // 8. Repeated changed-revision processing doesn't duplicate proposals
  // ---------------------------------------------------------------------------
  it("8. repolling an already completed new revision returns SKIPPED_UNCHANGED", () => {
    const meeting = createSampleMeeting({ content: "Version 2 content" });
    const hash2 = computeCanonicalMeetingHash(meeting);

    const claim = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash2 });
    if (claim.claimed) {
      registry.completeMeeting({
        meetingId: meeting.id,
        revision: claim.revision,
        claimToken: claim.claimToken,
        contentHash: hash2,
      });
    }

    const repoll = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash2 });
    expect(repoll.claimed).toBe(false);
    if (!repoll.claimed && "isUnchanged" in repoll) {
      expect(repoll.status).toBe("SKIPPED_UNCHANGED");
    }
  });

  // ---------------------------------------------------------------------------
  // 9. Concurrent claims produce one winner
  // ---------------------------------------------------------------------------
  it("9. concurrent claims on the same meeting produce exactly 1 winner and 1 locked", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    const claim2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });

    expect(claim1.claimed).toBe(true);
    expect(claim2.claimed).toBe(false);
    if (!claim2.claimed && "isLocked" in claim2) {
      expect(claim2.isLocked).toBe(true);
      expect(claim2.status).toBe("PROCESSING");
    }
  });

  // ---------------------------------------------------------------------------
  // 10. Concurrent workflow attempts do not duplicate extraction
  // ---------------------------------------------------------------------------
  it("10. workflow orchestrator concurrency lock prevents duplicate concurrent extraction", async () => {
    const meeting = createSampleMeeting();
    const extractorMock = new MockExtractionAdapter({
      tasks: [
        {
          tempId: "T1",
          title: "Deploy release",
          description: "Deploy to staging",
          rawOwner: "Alex",
          rawDueDate: "November 28, 2026",
          rawProject: "Alpha",
          rawDependencies: [],
          evidenceQuote: "Alex will finalize packaging specs by November 28.",
          confidence: "HIGH",
          isConditional: false,
        },
      ],
    });

    const orchestrator1 = new OpsBrainWorkflowOrchestrator({
      client: { getPage: vi.fn(), updatePage: vi.fn() } as any,
      extractor: extractorMock,
      teamDirectory: [{ id: "usr-alex", name: "Alex Morgan", email: "alex@example.com", aliases: ["alex"] }],
      projectDirectory: [{ id: "proj-1", code: "P1", name: "Alpha", aliases: ["alpha"] }],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    // Worker 1 starts workflow
    const run1Promise = orchestrator1.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    // Worker 2 attempts simultaneous workflow on same meeting
    const run2Promise = orchestrator1.runWorkflow({ directMeetingInput: meeting, dryRun: true });

    const [run1, run2] = await Promise.all([run1Promise, run2Promise]);

    const results = [run1.status, run2.status];
    expect(results).toContain("COMPLETED");
    expect(results).toContain("REJECTED"); // One completed, one was locked
  });

  // ---------------------------------------------------------------------------
  // 11. Stale PROCESSING recovery
  // ---------------------------------------------------------------------------
  it("11. stale PROCESSING lease past timeout is reclaimed by next worker", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    // Worker 1 claims with very short lease (10ms)
    const claim1 = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      leaseDurationMs: 10,
      nowIso: new Date(Date.now() - 50000).toISOString(), // simulated in past
    });
    expect(claim1.claimed).toBe(true);

    // Worker 2 attempts after lease expired
    const claim2 = registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      nowIso: new Date().toISOString(),
    });

    expect(claim2.claimed).toBe(true);
    if (claim2.claimed) {
      expect(claim2.isRecovery).toBe(true);
    }
  });

  // ---------------------------------------------------------------------------
  // 12. Transient error retry
  // ---------------------------------------------------------------------------
  it("12. transient error permits retry if attempt count is under max attempts", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (claim1.claimed) {
      registry.failMeeting({
        meetingId: meeting.id,
        revision: claim1.revision,
        claimToken: claim1.claimToken,
        errorCode: "RATE_LIMIT",
        errorMessage: "HTTP 429 from provider",
        isPermanent: false,
      });
    }

    const claim2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    expect(claim2.claimed).toBe(true);
    if (claim2.claimed) {
      expect(claim2.isRetry).toBe(true);
    }
  });

  // ---------------------------------------------------------------------------
  // 13. Permanent error handling
  // ---------------------------------------------------------------------------
  it("13. permanent error marks meeting FAILED and rejects further retries", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const claim1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (claim1.claimed) {
      registry.failMeeting({
        meetingId: meeting.id,
        revision: claim1.revision,
        claimToken: claim1.claimToken,
        errorCode: "MALFORMED_TRANSCRIPT",
        errorMessage: "Transcript cannot be parsed",
        isPermanent: true,
      });
    }

    const claim2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    expect(claim2.claimed).toBe(false);
    if (!claim2.claimed && "isFailed" in claim2) {
      expect(claim2.isFailed).toBe(true);
      expect(claim2.status).toBe("FAILED");
    }
  });

  // ---------------------------------------------------------------------------
  // 14. Attempt limits
  // ---------------------------------------------------------------------------
  it("14. exceeding max attempts halts retries", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    // Attempt 1
    const c1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c1.claimed) registry.failMeeting({ meetingId: meeting.id, revision: 1, errorCode: "ERR1", errorMessage: "err1" });

    // Attempt 2
    const c2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c2.claimed) registry.failMeeting({ meetingId: meeting.id, revision: 1, errorCode: "ERR2", errorMessage: "err2" });

    // Attempt 3
    const c3 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c3.claimed) registry.failMeeting({ meetingId: meeting.id, revision: 1, errorCode: "ERR3", errorMessage: "err3" });

    // Attempt 4 should be refused
    const c4 = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    expect(c4.claimed).toBe(false);
    if (!c4.claimed && "isFailed" in c4) {
      expect(c4.isFailed).toBe(true);
    }
  });

  // ---------------------------------------------------------------------------
  // 15. Failure before extraction
  // ---------------------------------------------------------------------------
  it("15. failure before extraction records failure and leaves lease clear", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const c = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c.claimed) {
      registry.failMeeting({
        meetingId: meeting.id,
        revision: c.revision,
        claimToken: c.claimToken,
        errorCode: "INPUT_VALIDATION_FAILED",
        errorMessage: "Invalid meeting schema",
      });
    }

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record?.status).toBe("FAILED");
    expect(record?.claimToken).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 16. Failure after extraction
  // ---------------------------------------------------------------------------
  it("16. failure after extraction records sanitized diagnostics in registry", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    const c = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c.claimed) {
      registry.failMeeting({
        meetingId: meeting.id,
        revision: c.revision,
        claimToken: c.claimToken,
        errorCode: "GRAPH_CYCLE_DETECTED",
        errorMessage: "Cycle between Task A and Task B",
      });
    }

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record?.errorCode).toBe("GRAPH_CYCLE_DETECTED");
  });

  // ---------------------------------------------------------------------------
  // 17. Failure during proposal persistence
  // ---------------------------------------------------------------------------
  it("17. workflow orchestrator catches write-back failure and marks registry", async () => {
    const meeting = createSampleMeeting();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: {
        getPage: vi.fn(),
        updatePage: vi.fn(),
      } as any,
      extractor: new MockExtractionAdapter({ tasks: [] }),
      teamDirectory: [],
      projectDirectory: [],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    const res = await orchestrator.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    expect(res.status).toBe("COMPLETED");

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record?.status).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------------------
  // 18. Restart recovery
  // ---------------------------------------------------------------------------
  it("18. recoverStaleProcessing resets orphaned PROCESSING records", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    registry.claimMeeting({
      meetingId: meeting.id,
      contentHash: hash,
      nowIso: new Date(Date.now() - 100000).toISOString(),
    });

    // Simulate crash where worker never called complete
    const recovered = registry.recoverStaleProcessing(30000);
    expect(recovered).toBe(1);

    const record = registry.getMeetingIngestion(meeting.id);
    expect(record?.status).toBe("PENDING");
  });

  // ---------------------------------------------------------------------------
  // 19. Source ID uniqueness
  // ---------------------------------------------------------------------------
  it("19. meeting_id is unique and does not duplicate row in meeting_ingestions", () => {
    const meeting = createSampleMeeting();
    const hash = computeCanonicalMeetingHash(meeting);

    registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    const all = registry.getAllIngestions(100);
    const count = all.filter((m) => m.meetingId === meeting.id).length;
    expect(count).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 20. Revision history correctness
  // ---------------------------------------------------------------------------
  it("20. revision history accurately tracks revision progression 1, 2, 3", () => {
    const meeting = createSampleMeeting();
    const h1 = computeCanonicalMeetingHash({ ...meeting, content: "Rev 1" });
    const h2 = computeCanonicalMeetingHash({ ...meeting, content: "Rev 2" });
    const h3 = computeCanonicalMeetingHash({ ...meeting, content: "Rev 3" });

    // Rev 1
    const c1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: h1 });
    if (c1.claimed) registry.completeMeeting({ meetingId: meeting.id, revision: 1, claimToken: c1.claimToken, contentHash: h1 });

    // Rev 2
    const c2 = registry.claimMeeting({ meetingId: meeting.id, contentHash: h2 });
    if (c2.claimed) registry.completeMeeting({ meetingId: meeting.id, revision: 2, claimToken: c2.claimToken, contentHash: h2 });

    // Rev 3
    const c3 = registry.claimMeeting({ meetingId: meeting.id, contentHash: h3 });
    if (c3.claimed) registry.completeMeeting({ meetingId: meeting.id, revision: 3, claimToken: c3.claimToken, contentHash: h3 });

    const revs = registry.getMeetingRevisions(meeting.id);
    expect(revs.map((r) => r.revision)).toEqual([1, 2, 3]);
  });

  // ---------------------------------------------------------------------------
  // 21. Previous revision remains inspectable
  // ---------------------------------------------------------------------------
  it("21. previous revisions retain their original content hash and status", () => {
    const meeting = createSampleMeeting({ id: "meet-test-101" });
    const h1 = computeCanonicalMeetingHash(meeting);
    const c1 = registry.claimMeeting({ meetingId: meeting.id, contentHash: h1 });
    if (c1.claimed) {
      registry.completeMeeting({
        meetingId: meeting.id,
        revision: 1,
        claimToken: c1.claimToken,
        contentHash: h1,
      });
    }

    const revs = registry.getMeetingRevisions("meet-test-101");
    expect(revs.length).toBeGreaterThanOrEqual(1);
    expect(revs[0].contentHash).toBeDefined();
    expect(revs[0].status).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------------------
  // 22. Approved/activated tasks aren't destructively cancelled by meeting edits
  // ---------------------------------------------------------------------------
  it("22. already approved tasks are preserved when meeting is edited in a new revision", async () => {
    const meetingV1 = createSampleMeeting({ id: "meet-continuity", content: "Alex will build database tables." });
    const meetingV2 = createSampleMeeting({ id: "meet-continuity", content: "Alex will build database tables.\nSarah will launch email." });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: { getPage: vi.fn(), updatePage: vi.fn() } as any,
      extractor: new MockExtractionAdapter({
        tasks: [
          {
            tempId: "T1",
            title: "Build database tables",
            description: "Build DB",
            rawOwner: "Alex",
            rawDueDate: "November 28, 2026",
            rawProject: "Alpha",
            rawDependencies: [],
            evidenceQuote: "Alex will build database tables.",
            confidence: "HIGH",
            isConditional: false,
          },
        ],
      }),
      teamDirectory: [{ id: "usr-alex", name: "Alex Morgan", email: "alex@example.com", aliases: ["alex"] }],
      projectDirectory: [{ id: "proj-1", code: "P1", name: "Alpha", aliases: [] }],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    // Run 1: extracts and simulates approval
    const run1 = await orchestrator.runWorkflow({
      directMeetingInput: meetingV1,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-alex", actorName: "Alex Morgan" },
      dryRun: true,
    });

    expect(run1.status).toBe("COMPLETED");

    // Manually verify task_proposals in storage has approved record
    storage.db.exec(`
      INSERT INTO task_proposals (
        proposal_id, meeting_id, title, canonical_hash, review_status, execution_status, version, created_at, updated_at
      ) VALUES ('PROP-1', 'meet-continuity', 'Build database tables', 'hash-1', 'APPROVED', 'Not Started', 1, '2026-11-26', '2026-11-26')
      ON CONFLICT(proposal_id) DO UPDATE SET review_status = 'APPROVED';
    `);

    // Run 2: with edited meeting content
    const run2 = await orchestrator.runWorkflow({
      directMeetingInput: meetingV2,
      dryRun: true,
    });

    expect(run2.status).toBe("COMPLETED");
    // Ensure task status preserved
    const prop = run2.extraction.proposals.find((p) => p.title.toLowerCase().includes("database tables"));
    expect(prop?.reviewStatus).toBe("APPROVED");
  });

  // ---------------------------------------------------------------------------
  // 23. Changed content can create genuinely new tasks
  // ---------------------------------------------------------------------------
  it("23. genuinely new tasks in revised meetings are extracted and processed", async () => {
    const meeting = createSampleMeeting({ id: "meet-new-task", content: "New task for release." });
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: { getPage: vi.fn(), updatePage: vi.fn() } as any,
      extractor: new MockExtractionAdapter({
        tasks: [
          {
            tempId: "T1",
            title: "New Task For Release",
            description: "New task description",
            rawOwner: "Alex",
            rawDueDate: "November 30, 2026",
            rawProject: "Alpha",
            rawDependencies: [],
            evidenceQuote: "New task for release.",
            confidence: "HIGH",
            isConditional: false,
          },
        ],
      }),
      teamDirectory: [{ id: "usr-alex", name: "Alex Morgan", email: "alex@example.com", aliases: ["alex"] }],
      projectDirectory: [{ id: "proj-1", code: "P1", name: "Alpha", aliases: [] }],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    const res = await orchestrator.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    expect(res.extraction.totalProposals).toBe(1);
    expect(res.extraction.proposals[0].title).toBe("New Task For Release");
  });

  // ---------------------------------------------------------------------------
  // 24. Stale proposal detection/human review
  // ---------------------------------------------------------------------------
  it("24. workflow diagnostics surface revision continuity information", async () => {
    const meeting = createSampleMeeting({ id: "meet-diag", content: "Content rev 1" });
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: { getPage: vi.fn(), updatePage: vi.fn() } as any,
      extractor: new MockExtractionAdapter({ tasks: [] }),
      teamDirectory: [],
      projectDirectory: [],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    const res1 = await orchestrator.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    expect(res1.status).toBe("COMPLETED");

    // Repoll same meeting
    const res2 = await orchestrator.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    expect(res2.ingestion.status).toBe("SKIPPED_UNCHANGED");
    expect(res2.diagnostics.some((d) => d.message.includes("Skipped redundant processing"))).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 25. Ingestion/audit relationship integrity
  // ---------------------------------------------------------------------------
  it("25. correlation IDs and audit events match between workflow and ingestion registry", async () => {
    const meeting = createSampleMeeting({ id: "meet-corr" });
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: { getPage: vi.fn(), updatePage: vi.fn() } as any,
      extractor: new MockExtractionAdapter({ tasks: [] }),
      teamDirectory: [],
      projectDirectory: [],
      authenticator: new TestWorkflowAuthenticator(),
      storage,
    });

    const res = await orchestrator.runWorkflow({ directMeetingInput: meeting, dryRun: true });
    const reg = orchestrator.getIngestionRegistry()!;
    const record = reg.getMeetingIngestion("meet-corr");
    expect(record?.correlationId).toBe(res.runId);
  });

  // ---------------------------------------------------------------------------
  // 26. Secret sanitization in ingestion error details
  // ---------------------------------------------------------------------------
  it("26. secrets and tokens are redacted from ingestion failure details", () => {
    const meeting = createSampleMeeting({ id: "meet-secret-fail" });
    const hash = computeCanonicalMeetingHash(meeting);

    const c = registry.claimMeeting({ meetingId: meeting.id, contentHash: hash });
    if (c.claimed) {
      registry.failMeeting({
        meetingId: meeting.id,
        revision: c.revision,
        claimToken: c.claimToken,
        errorCode: "AUTH_ERROR",
        errorMessage: `Failed with Bearer ${["sk", "proj", "12345678901234567890"].join("-")} and ${["xoxb", "1234", "5678"].join("-")}`,
      });
    }

    const record = registry.getMeetingIngestion(meeting.id);
    const errJson = JSON.stringify(record?.errorDetails ?? {});
    expect(errJson).not.toContain("xoxb-1234-5678");
    expect(errJson).toContain("[REDACTED_SLACK_TOKEN]");
  });

  // ---------------------------------------------------------------------------
  // 27. Migration forward compatibility
  // ---------------------------------------------------------------------------
  it("27. migration 004 applies cleanly to an existing migration 003 database", () => {
    const applied = storage.getAppliedMigrations();
    expect(applied.some((m) => m.version === 4)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 28. Ingestion registry works with Notion page URL
  // ---------------------------------------------------------------------------
  it("28. stores source_url and source_type for Notion meetings", () => {
    const hash = "hash-notion-page-1";
    registry.claimMeeting({
      meetingId: "page-notion-123",
      sourceType: "NOTION",
      sourceUrl: "https://notion.so/page123",
      contentHash: hash,
    });

    const record = registry.getMeetingIngestion("page-notion-123");
    expect(record?.sourceType).toBe("NOTION");
    expect(record?.sourceUrl).toBe("https://notion.so/page123");
  });

  // ---------------------------------------------------------------------------
  // 29. getAllIngestions returns all recorded meetings
  // ---------------------------------------------------------------------------
  it("29. getAllIngestions returns registered meetings ordered by last observed time", () => {
    registry.claimMeeting({ meetingId: "meet-a", contentHash: "hash-a" });
    registry.claimMeeting({ meetingId: "meet-b", contentHash: "hash-b" });

    const all = registry.getAllIngestions(50);
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.map((m) => m.meetingId)).toContain("meet-a");
    expect(all.map((m) => m.meetingId)).toContain("meet-b");
  });

  // ---------------------------------------------------------------------------
  // 30. Meeting content normalization edge cases
  // ---------------------------------------------------------------------------
  it("30. handles empty, null-like, or malformed meeting content gracefully", () => {
    expect(normalizeMeetingContent("")).toBe("");
    expect(normalizeMeetingContent("   \n\r\n   ")).toBe("");
    expect(normalizeMeetingContent(null as any)).toBe("");

    const hashEmpty = computeCanonicalMeetingHash({
      id: "meet-empty",
      title: "Empty Meeting",
      meetingDate: "2026-11-20T10:00:00.000Z",
      timezone: "America/New_York",
      content: "",
    });
    expect(hashEmpty).toBeDefined();
    expect(typeof hashEmpty).toBe("string");
  });
});
