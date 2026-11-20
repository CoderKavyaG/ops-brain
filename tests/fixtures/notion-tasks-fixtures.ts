import type {
  NotionDatabaseResponse,
  NotionDataSourceResponse,
  NotionPropertySchema,
} from "../../src/integrations/notion/types.js";
import type { TaskProposal } from "../../src/contracts/task-proposal.js";

export const sampleTasksDatabaseResponse: NotionDatabaseResponse = {
  id: "db-tasks-456",
  title: [{ plain_text: "Just Sortd Tasks Database" }],
  data_sources: [
    {
      id: "ds-tasks-789",
      name: "Tasks",
    },
  ],
};

export const sampleTasksDataSourceProperties: Record<string, NotionPropertySchema> = {
  "Task Name": {
    id: "prop-title-1",
    name: "Task Name",
    type: "title",
  },
  Assignee: {
    id: "prop-people-1",
    name: "Assignee",
    type: "people",
  },
  "Due Date": {
    id: "prop-date-1",
    name: "Due Date",
    type: "date",
  },
  Project: {
    id: "prop-rel-proj",
    name: "Project",
    type: "relation",
    relation: { database_id: "db-projects-123" },
  },
  "Review Status": {
    id: "prop-status-rev",
    name: "Review Status",
    type: "status",
    status: {
      options: [
        { id: "opt-rev-1", name: "Ready for Approval", color: "green" },
        { id: "opt-rev-2", name: "Needs Clarification", color: "yellow" },
        { id: "opt-rev-3", name: "Approved", color: "blue" },
        { id: "opt-rev-4", name: "Rejected", color: "red" },
      ],
    },
  },
  Status: {
    id: "prop-status-exec",
    name: "Status",
    type: "status",
    status: {
      options: [
        { id: "opt-exec-1", name: "Not Started", color: "gray" },
        { id: "opt-exec-2", name: "In Progress", color: "blue" },
        { id: "opt-exec-3", name: "Done", color: "green" },
      ],
    },
  },
  "Proposal ID": {
    id: "prop-txt-pid",
    name: "Proposal ID",
    type: "rich_text",
  },
  "Proposal Version": {
    id: "prop-num-ver",
    name: "Proposal Version",
    type: "number",
    number: { format: "number" },
  },
  "Proposal Hash": {
    id: "prop-txt-phash",
    name: "Proposal Hash",
    type: "rich_text",
  },
  "Ambiguity Flags": {
    id: "prop-ms-flags",
    name: "Ambiguity Flags",
    type: "multi_select",
    multi_select: {
      options: [
        { id: "f-1", name: "AMBIGUOUS_DUE_DATE" },
        { id: "f-2", name: "CONDITIONAL_COMMITMENT" },
        { id: "f-3", name: "UNRESOLVED_PROJECT" },
      ],
    },
  },
  "Source Meeting": {
    id: "prop-rel-meet",
    name: "Source Meeting",
    type: "relation",
    relation: { database_id: "db-meetings-123" },
  },
};

export const sampleTasksDataSourceResponse: NotionDataSourceResponse = {
  id: "ds-tasks-789",
  name: "Tasks",
  parent: {
    type: "database_id",
    database_id: "db-tasks-456",
  },
  properties: sampleTasksDataSourceProperties,
};

export const sampleIncompatibleDataSourceProperties: Record<string, NotionPropertySchema> = {
  // Missing a 'title' type property entirely (has rich_text instead)
  "Task Name": {
    id: "prop-title-bad",
    name: "Task Name",
    type: "rich_text",
  },
  // Incompatible Assignee type (select instead of people)
  Assignee: {
    id: "prop-people-bad",
    name: "Assignee",
    type: "select",
  },
  "Due Date": {
    id: "prop-date-bad",
    name: "Due Date",
    type: "number",
  },
};

export const sampleTaskProposalForWriteBack: TaskProposal = {
  id: "PROP-1",
  title: "Complete database schema migration",
  description: "Run migrations and index optimizations for Q4 modernization",
  owner: {
    status: "RESOLVED",
    resolvedMemberId: "usr-alice",
    rawMention: "Alice",
    candidateMemberIds: ["usr-alice"],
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
    rawExpression: "by 2026-11-24",
    reason: null,
  },
  dependencies: {
    relationships: [
      {
        rawReference: "database tables",
        targetTaskId: "PROP-2",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "Alice will complete migration once tables are created.",
        isCycleParticipant: false,
      },
    ],
    hasCycle: false,
  },
  evidence: {
    sourceQuote: "Alice will complete the database schema migration by 2026-11-24.",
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

export const sampleAmbiguousTaskProposalForWriteBack: TaskProposal = {
  id: "PROP-2",
  title: "Coordinate launch event marketing campaign",
  description: "Execute marketing blasts subject to executive sign-off",
  owner: {
    status: "AMBIGUOUS",
    resolvedMemberId: null,
    rawMention: "Marketing",
    candidateMemberIds: ["usr-bob", "usr-charlie"],
  },
  project: {
    status: "UNRESOLVED",
    resolvedProjectId: null,
    rawMention: "Brand Initiative",
    candidateProjectIds: [],
  },
  dueDate: {
    status: "AMBIGUOUS",
    resolvedDate: null,
    rawExpression: "next week",
    reason: "Expression 'next week' lacks a specific day of the week",
  },
  dependencies: {
    relationships: [],
    hasCycle: false,
  },
  evidence: {
    sourceQuote: "Marketing will coordinate the campaign next week if budget is approved.",
    evidenceFound: true,
    verifiedInSource: true,
    semanticSupport: "NOT_EVALUATED",
    verificationFailureReason: null,
  },
  confidence: "MEDIUM",
  reviewStatus: "NEEDS_CLARIFICATION",
  ambiguityFlags: ["AMBIGUOUS_OWNER", "AMBIGUOUS_DUE_DATE", "CONDITIONAL_COMMITMENT"],
  clarificationReasons: [
    "Owner mention 'Marketing' is ambiguous: matches multiple candidates.",
    "Due date 'next week' is ambiguous.",
    "Commitment is conditional upon external budget approval.",
  ],
  isConditional: true,
};
