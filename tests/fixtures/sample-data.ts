import type {
  MeetingInput,
  TeamMember,
  Project,
  RawExtractedTask,
  TaskProposal,
} from "../../src/contracts/index.js";

export const sampleMeetingInput: MeetingInput = {
  id: "meet-101",
  title: "Q4 Infrastructure & Migration Sync",
  content:
    "Alice agreed to complete the database schema migration by next Tuesday. Bob will review the security checklist once migration is done.",
  meetingDate: "2026-11-20T10:00:00Z",
  timezone: "America/New_York",
  attendees: ["Alice Smith", "Bob Jones"],
};

export const sampleTeamDirectory: TeamMember[] = [
  {
    id: "usr-1",
    name: "Alice Smith",
    email: "alice@example.com",
    role: "Senior Backend Engineer",
    aliases: ["Alice", "AS"],
  },
  {
    id: "usr-2",
    name: "Bob Jones",
    email: "bob@example.com",
    role: "Security Lead",
    aliases: ["Bob", "BJ"],
  },
];

export const sampleProjectDirectory: Project[] = [
  {
    id: "proj-infra",
    name: "Infrastructure Modernization",
    code: "INFRA",
    aliases: ["database migration", "infra sync"],
    description: "Database and cloud infrastructure upgrades",
  },
];

export const sampleRawTask: RawExtractedTask = {
  tempId: "T1",
  title: "Complete database schema migration",
  description: "Prepare and run migrations for Q4 upgrade",
  rawOwner: "Alice",
  rawDueDate: "next Tuesday",
  rawProject: "Infrastructure Modernization",
  rawDependencies: [],
  evidenceQuote:
    "Alice agreed to complete the database schema migration by next Tuesday.",
  confidence: "HIGH",
  isConditional: false,
};

export const sampleTaskProposalReady: TaskProposal = {
  id: "task-prop-1",
  title: "Complete database schema migration",
  description: "Prepare and run migrations for Q4 upgrade",
  owner: {
    status: "RESOLVED",
    resolvedMemberId: "usr-1",
    rawMention: "Alice",
    candidateMemberIds: ["usr-1"],
  },
  project: {
    status: "RESOLVED",
    resolvedProjectId: "proj-infra",
    rawMention: "Infrastructure Modernization",
    candidateProjectIds: ["proj-infra"],
  },
  dueDate: {
    status: "RESOLVED",
    resolvedDate: "2026-11-24",
    rawExpression: "next Tuesday",
    reason: null,
  },
  dependencies: {
    relationships: [],
    hasCycle: false,
    cyclePath: undefined,
  },
  evidence: {
    sourceQuote:
      "Alice agreed to complete the database schema migration by next Tuesday.",
    evidenceFound: true,
    verifiedInSource: true,
    semanticSupport: "NOT_EVALUATED",
    verificationFailureReason: null,
  },
  confidence: "HIGH",
  reviewStatus: "READY_FOR_APPROVAL",
  ambiguityFlags: [],
  clarificationReasons: [],
  isConditional: false,
};

export const sampleTaskProposalUnassigned: TaskProposal = {
  id: "task-prop-2",
  title: "Document migration playbook",
  description: "Write runbook for deployment day",
  owner: {
    status: "UNASSIGNED",
    resolvedMemberId: null,
    rawMention: null,
    candidateMemberIds: [],
  },
  project: {
    status: "UNASSIGNED",
    resolvedProjectId: null,
    rawMention: null,
    candidateProjectIds: [],
  },
  dueDate: {
    status: "UNSET",
    resolvedDate: null,
    rawExpression: null,
    reason: "No deadline committed in discussion",
  },
  dependencies: {
    relationships: [
      {
        rawReference: "database schema migration",
        targetTaskId: "task-prop-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "once migration is done",
        isCycleParticipant: false,
      },
    ],
    hasCycle: false,
  },
  evidence: {
    sourceQuote: "We should probably write up a playbook for deployment day.",
    evidenceFound: true,
    verifiedInSource: true,
    semanticSupport: "NOT_EVALUATED",
    verificationFailureReason: null,
  },
  confidence: "MEDIUM",
  reviewStatus: "NEEDS_CLARIFICATION",
  ambiguityFlags: ["UNASSIGNED_OWNER"],
  clarificationReasons: ["Task has no committed owner"],
  isConditional: false,
};
