import crypto from "crypto";
import type { TaskProposal } from "../../contracts/task-proposal.js";
import { computeCanonicalProposalHash } from "../../engine/canonical-hash.js";
import type {
  ResolvedTasksSchemaMapping,
  NotionBlockObject,
  NotionRichTextItem,
} from "./types.js";

export interface SerializationOptions {
  proposal: TaskProposal;
  meetingId: string;
  sourceMeetingUrl?: string;
  proposalVersion?: number;
  mapping: ResolvedTasksSchemaMapping;
  // Optional Notion User ID resolver (internal member ID -> Notion User ID)
  resolveNotionUserId?: (memberId: string) => string | undefined;
  // Optional Project Page ID resolver (internal project ID -> Notion Project Page ID)
  resolveNotionProjectId?: (projectId: string) => string | undefined;
  // Whether this serialization is for creating a new proposal page (defaults to true)
  isCreation?: boolean;
}

export interface ManagedFieldsSnapshot {
  title: string;
  dueDate: string | null;
  assigneeId: string | null;
  projectId: string | null;
  reviewStatus: string;
}

export function computeManagedFieldsHash(snapshot: ManagedFieldsSnapshot): string {
  const raw = `${snapshot.title.trim().toLowerCase()}|${snapshot.dueDate ?? "null"}|${snapshot.assigneeId ?? "null"}|${snapshot.projectId ?? "null"}|${snapshot.reviewStatus}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export interface SerializedNotionProposal {
  properties: Record<string, unknown>;
  children: NotionBlockObject[];
  externalProposalId: string;
  proposalVersion: number;
  managedFieldsHash: string;
  canonicalProposalHash: string;
  snapshot: ManagedFieldsSnapshot;
  diagnostics?: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }>;
}

/**
 * Creates rich text array from plain text.
 */
function toRichText(text: string): NotionRichTextItem[] {
  return [{ type: "text", plain_text: text, text: { content: text } }];
}

/**
 * Serializes a TaskProposal into Notion page properties and informative content blocks.
 * Designed for human review: transparently displays confidence, evidence quotes,
 * ambiguity flags, and dependency warnings without presenting unverified model outputs as fact.
 */
export class NotionProposalSerializer {
  serialize(options: SerializationOptions): SerializedNotionProposal {
    const {
      proposal,
      meetingId,
      sourceMeetingUrl,
      proposalVersion = 1,
      mapping,
      resolveNotionUserId,
      resolveNotionProjectId,
    } = options;

    const externalProposalId = `${meetingId}:${proposal.id}`;
    const properties: Record<string, unknown> = {};

    // 1. Task Title (Mandatory)
    if (mapping.mappedFields.title) {
      properties[mapping.mappedFields.title.propertyName] = {
        title: toRichText(proposal.title),
      };
    }

    // 2. Assignee / Owner
    if (mapping.mappedFields.assignee) {
      const propName = mapping.mappedFields.assignee.propertyName;
      if (
        proposal.owner.status === "RESOLVED" &&
        proposal.owner.resolvedMemberId
      ) {
        const notionUserId = resolveNotionUserId
          ? resolveNotionUserId(proposal.owner.resolvedMemberId)
          : undefined;

        if (notionUserId) {
          properties[propName] = {
            people: [{ object: "user", id: notionUserId }],
          };
        } else {
          // If no mapped Notion user ID, leave unassigned in property
          properties[propName] = { people: [] };
        }
      } else {
        // UNASSIGNED, AMBIGUOUS, or UNRESOLVED
        properties[propName] = { people: [] };
      }
    }

    // 3. Due Date
    if (mapping.mappedFields.dueDate) {
      const propName = mapping.mappedFields.dueDate.propertyName;
      if (
        proposal.dueDate.status === "RESOLVED" &&
        proposal.dueDate.resolvedDate
      ) {
        properties[propName] = {
          date: { start: proposal.dueDate.resolvedDate },
        };
      } else {
        properties[propName] = { date: null };
      }
    }

    // 4. Project
    if (mapping.mappedFields.project) {
      const propConfig = mapping.mappedFields.project;
      const propName = propConfig.propertyName;

      if (
        proposal.project.status === "RESOLVED" &&
        proposal.project.resolvedProjectId
      ) {
        if (propConfig.propertyType === "relation") {
          const projectPageId = resolveNotionProjectId
            ? resolveNotionProjectId(proposal.project.resolvedProjectId)
            : undefined;
          if (projectPageId) {
            properties[propName] = {
              relation: [{ id: projectPageId }],
            };
          }
        } else if (propConfig.propertyType === "select") {
          const optionName =
            proposal.project.rawMention ?? proposal.project.resolvedProjectId;
          const matchedOption = propConfig.options?.find(
            (opt) => opt.toLowerCase() === optionName?.toLowerCase()
          );
          if (matchedOption) {
            properties[propName] = { select: { name: matchedOption } };
          } else if (!propConfig.options || propConfig.options.length === 0) {
            // No options defined in reflection; fallback
            properties[propName] = { select: { name: optionName } };
          } else {
            // Disallow creating unapproved select tags in Notion schema
            properties[propName] = { select: null };
          }
        } else if (propConfig.propertyType === "rich_text") {
          properties[propName] = {
            rich_text: toRichText(
              proposal.project.rawMention ?? proposal.project.resolvedProjectId
            ),
          };
        }
      }
    }

    // 5. Review Status
    if (mapping.mappedFields.reviewStatus) {
      const propConfig = mapping.mappedFields.reviewStatus;
      const propName = propConfig.propertyName;
      const statusValue =
        proposal.reviewStatus === "READY_FOR_APPROVAL"
          ? "Ready for Approval"
          : "Needs Clarification";

      const matchedOption = propConfig.options?.find(
        (opt) => opt.toLowerCase() === statusValue.toLowerCase()
      );

      if (matchedOption) {
        if (propConfig.propertyType === "status") {
          properties[propName] = { status: { name: matchedOption } };
        } else if (propConfig.propertyType === "select") {
          properties[propName] = { select: { name: matchedOption } };
        } else if (propConfig.propertyType === "multi_select") {
          properties[propName] = { multi_select: [{ name: matchedOption }] };
        }
      } else if (!propConfig.options || propConfig.options.length === 0) {
        if (propConfig.propertyType === "status") {
          properties[propName] = { status: { name: statusValue } };
        } else if (propConfig.propertyType === "select") {
          properties[propName] = { select: { name: statusValue } };
        } else if (propConfig.propertyType === "multi_select") {
          properties[propName] = { multi_select: [{ name: statusValue }] };
        }
      } else {
        // Option does not exist in schema; do not write invalid option to prevent 400 validation error
      }
    }

    // 6. Source Meeting Reference
    if (mapping.mappedFields.sourceMeeting) {
      const propConfig = mapping.mappedFields.sourceMeeting;
      const propName = propConfig.propertyName;

      if (propConfig.propertyType === "relation" && meetingId) {
        const cleanMeetingId = meetingId.replace(/-/g, "");
        if (/^[0-9a-f]{32}$/i.test(cleanMeetingId)) {
          properties[propName] = { relation: [{ id: meetingId }] };
        }
      } else if (propConfig.propertyType === "url" && sourceMeetingUrl) {
        properties[propName] = { url: sourceMeetingUrl };
      } else if (propConfig.propertyType === "rich_text") {
        properties[propName] = { rich_text: toRichText(`Meeting: ${meetingId}`) };
      }
    }

    // 7. Stable Proposal ID
    if (mapping.mappedFields.proposalId) {
      const propName = mapping.mappedFields.proposalId.propertyName;
      properties[propName] = { rich_text: toRichText(externalProposalId) };
    }

    // 8. Proposal Version
    if (mapping.mappedFields.proposalVersion) {
      const propConfig = mapping.mappedFields.proposalVersion;
      const propName = propConfig.propertyName;
      if (propConfig.propertyType === "number") {
        properties[propName] = { number: proposalVersion };
      } else {
        properties[propName] = { rich_text: toRichText(String(proposalVersion)) };
      }
    }

    // 9. Snapshot Hash for Human Edit Protection
    const snapshot: ManagedFieldsSnapshot = {
      title: proposal.title,
      dueDate: proposal.dueDate.status === "RESOLVED" ? proposal.dueDate.resolvedDate : null,
      assigneeId: proposal.owner.status === "RESOLVED" ? proposal.owner.resolvedMemberId : null,
      projectId: proposal.project.status === "RESOLVED" ? proposal.project.resolvedProjectId : null,
      reviewStatus: proposal.reviewStatus,
    };
    const canonicalProposalHash = computeCanonicalProposalHash(proposal, {
      meetingId,
      sourceVersion: proposalVersion,
    });
    // Unified canonical content hash: replaces legacy 5-field snapshot with full deterministic contract hash
    const managedFieldsHash = canonicalProposalHash;

    if (mapping.mappedFields.proposalHash) {
      const propName = mapping.mappedFields.proposalHash.propertyName;
      properties[propName] = { rich_text: toRichText(canonicalProposalHash) };
    }

    // 10. Ambiguity Flags
    if (mapping.mappedFields.ambiguityFlags && proposal.ambiguityFlags.length > 0) {
      const propConfig = mapping.mappedFields.ambiguityFlags;
      const propName = propConfig.propertyName;
      if (propConfig.propertyType === "multi_select") {
        properties[propName] = {
          multi_select: proposal.ambiguityFlags.map((flag) => ({ name: flag })),
        };
      } else {
        properties[propName] = {
          rich_text: toRichText(proposal.ambiguityFlags.join(", ")),
        };
      }
    }

    // 11. Execution Status (Initialized to "Not Started" only on proposal creation if mapped & supported)
    const diagnostics: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }> = [];
    const isCreation = options.isCreation ?? true;
    if (isCreation && mapping.mappedFields.executionStatus) {
      const execPropConfig = mapping.mappedFields.executionStatus;
      const propName = execPropConfig.propertyName;
      const targetOptionName = "Not Started";

      if (execPropConfig.propertyType === "select") {
        const matchedOption = execPropConfig.options?.find(
          (opt) => opt.toLowerCase() === targetOptionName.toLowerCase()
        );
        if (matchedOption) {
          properties[propName] = { select: { name: matchedOption } };
          diagnostics.push({
            level: "INFO",
            message: `Initialized Execution Status to '${matchedOption}' for proposal ${proposal.id}`,
          });
        } else if (!execPropConfig.options || execPropConfig.options.length === 0) {
          // No options defined in reflection; fallback
          properties[propName] = { select: { name: targetOptionName } };
          diagnostics.push({
            level: "INFO",
            message: `Initialized Execution Status to '${targetOptionName}' for proposal ${proposal.id}`,
          });
        } else {
          diagnostics.push({
            level: "WARNING",
            message: `Execution Status select property '${propName}' does not support option '${targetOptionName}'. Available options: [${execPropConfig.options.join(", ")}]. Field omitted during proposal initialization.`,
          });
        }
      } else if (execPropConfig.propertyType === "status") {
        const matchedOption = execPropConfig.options?.find(
          (opt) => opt.toLowerCase() === targetOptionName.toLowerCase()
        );
        if (matchedOption) {
          properties[propName] = { status: { name: matchedOption } };
          diagnostics.push({
            level: "INFO",
            message: `Initialized Execution Status to '${matchedOption}' for proposal ${proposal.id}`,
          });
        } else if (!execPropConfig.options || execPropConfig.options.length === 0) {
          properties[propName] = { status: { name: targetOptionName } };
          diagnostics.push({
            level: "INFO",
            message: `Initialized Execution Status to '${targetOptionName}' for proposal ${proposal.id}`,
          });
        } else {
          diagnostics.push({
            level: "WARNING",
            message: `Execution Status status property '${propName}' does not support option '${targetOptionName}'. Available options: [${execPropConfig.options.join(", ")}]. Field omitted during proposal initialization.`,
          });
        }
      } else {
        diagnostics.push({
          level: "WARNING",
          message: `Execution Status property '${propName}' has unsupported type '${execPropConfig.propertyType}' (expected 'select' or 'status'). Field omitted during proposal initialization.`,
        });
      }
    }

    // Build human-readable review content blocks
    const children = this.buildPageContentBlocks(
      proposal,
      externalProposalId,
      proposalVersion,
      managedFieldsHash
    );

    return {
      properties,
      children,
      externalProposalId,
      proposalVersion,
      managedFieldsHash,
      canonicalProposalHash,
      snapshot,
      diagnostics,
    };
  }

  private buildPageContentBlocks(
    proposal: TaskProposal,
    externalProposalId: string,
    proposalVersion: number,
    managedFieldsHash: string
  ): NotionBlockObject[] {
    const blocks: NotionBlockObject[] = [];

    // Block 1: Review Callout Box with review status, hash, and ambiguity reasons
    const isReady = proposal.reviewStatus === "READY_FOR_APPROVAL";
    const statusHeader = isReady
      ? "READY FOR APPROVAL"
      : "NEEDS CLARIFICATION";

    let calloutText = `Ops Brain Review Status: ${statusHeader}\nProposal ID: ${externalProposalId} (v${proposalVersion})\nSnapshot Hash: ${managedFieldsHash}\nNote: Human review and explicit confirmation are required before execution.`;
    if (proposal.isConditional) {
      calloutText += "\n⚠️ CONDITIONAL COMMITMENT: This task was identified as contingent upon an external event or approval.";
    }
    const hasInferredDeps = proposal.dependencies.relationships.some((d) => d.provenance === "INFERRED");
    if (hasInferredDeps) {
      calloutText += "\n💡 INFERRED DEPENDENCY SUGGESTION: Contains suggested workflow dependencies that require human confirmation before becoming active execution constraints.";
    }
    if (proposal.clarificationReasons.length > 0) {
      calloutText += `\n\nClarification Required:\n• ${proposal.clarificationReasons.join("\n• ")}`;
    }

    blocks.push({
      id: "callout-review",
      type: "callout",
      has_children: false,
      callout: {
        rich_text: toRichText(calloutText),
      },
    });

    // Block 2: Evidence Quote and Provenance
    blocks.push({
      id: "heading-evidence",
      type: "heading_3",
      has_children: false,
      heading_3: {
        rich_text: toRichText("Transcript Evidence & Provenance"),
      },
    });

    blocks.push({
      id: "quote-evidence",
      type: "quote",
      has_children: false,
      quote: {
        rich_text: toRichText(`"${proposal.evidence.sourceQuote}"`),
      },
    });

    blocks.push({
      id: "p-disclaimer",
      type: "paragraph",
      has_children: false,
      paragraph: {
        rich_text: toRichText(
          "Provenance note: The quote above was verified as present in the meeting transcript. Substring presence confirms discussion but does not evaluate semantic agreement, negation, or operational capacity."
        ),
      },
    });

    // Block 3: Description if present
    if (proposal.description && proposal.description.trim()) {
      blocks.push({
        id: "heading-desc",
        type: "heading_3",
        has_children: false,
        heading_3: {
          rich_text: toRichText("Proposed Description"),
        },
      });
      blocks.push({
        id: "p-desc",
        type: "paragraph",
        has_children: false,
        paragraph: {
          rich_text: toRichText(proposal.description),
        },
      });
    }

    // Block 4: Proposed Resolution Breakdown & Diagnostic Confidence Semantics
    blocks.push({
      id: "heading-summary",
      type: "heading_3",
      has_children: false,
      heading_3: {
        rich_text: toRichText("Proposed Resolution Details"),
      },
    });

    const ownerSummary =
      proposal.owner.status === "RESOLVED"
        ? `Proposed Owner: Member ID [${proposal.owner.resolvedMemberId}] (Mention: "${proposal.owner.rawMention}")`
        : `Proposed Owner: ${proposal.owner.status} (Mention: "${proposal.owner.rawMention ?? "None"}")`;

    const dateSummary =
      proposal.dueDate.status === "RESOLVED"
        ? `Proposed Due Date: ${proposal.dueDate.resolvedDate} (Expression: "${proposal.dueDate.rawExpression}")`
        : `Proposed Due Date: ${proposal.dueDate.status} (Expression: "${proposal.dueDate.rawExpression ?? "None"}" - ${proposal.dueDate.reason ?? ""})`;

    const projectSummary =
      proposal.project.status === "RESOLVED"
        ? `Proposed Project: Project ID [${proposal.project.resolvedProjectId}] (Mention: "${proposal.project.rawMention}")`
        : `Proposed Project: ${proposal.project.status} (Mention: "${proposal.project.rawMention ?? "None"}")`;

    // Diagnostic confidence statement: Explicitly non-verifying
    const confidenceSummary = `Diagnostic Confidence: ${proposal.confidence}. Diagnostic score only: reflects extraction certainty from transcript phrasing and does not constitute verification of feasibility, operational capacity, or human approval.`;

    blocks.push({
      id: "bullet-owner",
      type: "bulleted_list_item",
      has_children: false,
      bulleted_list_item: { rich_text: toRichText(ownerSummary) },
    });

    blocks.push({
      id: "bullet-date",
      type: "bulleted_list_item",
      has_children: false,
      bulleted_list_item: { rich_text: toRichText(dateSummary) },
    });

    blocks.push({
      id: "bullet-proj",
      type: "bulleted_list_item",
      has_children: false,
      bulleted_list_item: { rich_text: toRichText(projectSummary) },
    });

    blocks.push({
      id: "bullet-confidence",
      type: "bulleted_list_item",
      has_children: false,
      bulleted_list_item: { rich_text: toRichText(confidenceSummary) },
    });

    // Block 5: Dependencies
    if (proposal.dependencies.relationships.length > 0) {
      blocks.push({
        id: "heading-deps",
        type: "heading_3",
        has_children: false,
        heading_3: { rich_text: toRichText("Task Dependencies") },
      });

      for (let i = 0; i < proposal.dependencies.relationships.length; i++) {
        const dep = proposal.dependencies.relationships[i];
        const target = dep.targetTaskId ?? dep.rawReference;
        let depText = "";

        if (dep.provenance === "INFERRED") {
          depText = `• 💡 [INFERRED DEPENDENCY SUGGESTION] Suggested Prerequisite: ${target} (Status: Pending Human Confirmation — NOT an active execution constraint)\n  - Inference Reason: ${dep.inferenceReason || "Workflow lifecycle dependency"}\n  - Confirmation: Can be accepted during proposal approval to activate execution ordering.`;
        } else if (dep.provenance === "CONFIRMED") {
          depText = `• [HUMAN-CONFIRMED DEPENDENCY] Target: ${target} - Relationship: ${dep.relationshipType} (Active execution constraint confirmed by reviewer)`;
        } else {
          depText = `• [EXPLICIT DEPENDENCY] Target: ${target} - Relationship: ${dep.relationshipType} (Active execution constraint) - Evidence: "${dep.evidenceQuote}"`;
        }

        blocks.push({
          id: `p-dep-${i}`,
          type: "paragraph",
          has_children: false,
          paragraph: { rich_text: toRichText(depText) },
        });
      }

      if (proposal.dependencies.hasCycle) {
        blocks.push({
          id: "callout-cycle",
          type: "callout",
          has_children: false,
          callout: {
            rich_text: toRichText(
              "⚠️ DEPENDENCY CYCLE DETECTED: This task is part of a circular blocking loop. Dependencies must be clarified or broken before execution."
            ),
          },
        });
      }
    }

    return blocks;
  }
}
