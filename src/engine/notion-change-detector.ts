import crypto from "crypto";
import { deterministicStringify } from "./canonical-hash.js";
import type {
  CanonicalTask,
  CanonicalTaskStatus,
  TaskChangeType,
} from "../contracts/operational-memory.js";
import type {
  ExternalTaskObservation,
  NotionTaskSnapshot,
  ExternalTaskFieldChange,
  ExternalTaskDiff,
} from "../contracts/notion-sync.js";
import type { IdentityResolver } from "./identity-resolver.js";

export class NotionChangeDetector {
  constructor(private readonly identityResolver: IdentityResolver | null = null) {}

  /**
   * Normalizes raw status from external Notion representation to CanonicalTaskStatus.
   */
  normalizeStatus(rawStatus: string | null | undefined): CanonicalTaskStatus {
    if (!rawStatus) return "PROPOSED";
    const s = rawStatus.trim().toLowerCase().replace(/[\s_-]+/g, " ");

    if (["done", "completed", "complete", "finished", "resolved"].includes(s)) {
      return "COMPLETED";
    }
    if (["in progress", "in prog", "doing", "active", "wip"].includes(s)) {
      return "IN_PROGRESS";
    }
    if (["blocked", "waiting", "on hold", "paused", "impeded"].includes(s)) {
      return "BLOCKED";
    }
    if (["cancelled", "canceled", "abandoned", "wont do", "won't do"].includes(s)) {
      return "CANCELLED";
    }
    if (["superseded", "replaced"].includes(s)) {
      return "SUPERSEDED";
    }
    if (["to do", "todo", "not started", "backlog", "proposed", "ready for approval"].includes(s)) {
      return "PROPOSED";
    }

    // Default fallback preserving uppercase
    return "PROPOSED";
  }

  /**
   * Normalizes due date to YYYY-MM-DD format.
   */
  normalizeDueDate(rawDate: string | null | undefined): string | null {
    if (!rawDate) return null;
    const trimmed = rawDate.trim();
    if (!trimmed) return null;

    // Extract YYYY-MM-DD
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];

    try {
      const d = new Date(trimmed);
      if (!isNaN(d.getTime())) {
        return d.toISOString().split("T")[0];
      }
    } catch {}

    return null;
  }

  /**
   * Normalizes priority to URGENT | HIGH | MEDIUM | LOW.
   */
  normalizePriority(rawPriority: string | null | undefined): "URGENT" | "HIGH" | "MEDIUM" | "LOW" {
    if (!rawPriority) return "MEDIUM";
    const p = rawPriority.trim().toLowerCase();

    if (["urgent", "critical", "p0", "highest"].includes(p)) return "URGENT";
    if (["high", "p1", "important"].includes(p)) return "HIGH";
    if (["medium", "normal", "p2", "standard"].includes(p)) return "MEDIUM";
    if (["low", "p3", "minor", "trivial"].includes(p)) return "LOW";

    return "MEDIUM";
  }

  /**
   * Normalizes title by trimming and collapsing multiple spaces.
   */
  normalizeTitle(rawTitle: string | null | undefined): string {
    if (!rawTitle) return "";
    return rawTitle.trim().replace(/\s+/g, " ");
  }

  /**
   * Normalizes description by trimming trailing spaces and standardizing line breaks.
   */
  normalizeDescription(rawDesc: string | null | undefined): string | null {
    if (!rawDesc) return null;
    const trimmed = rawDesc.replace(/\r\n/g, "\n").trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Resolves external owner ID/name to canonical person ID if possible.
   * Preserves external ID without weakly merging into arbitrary persons.
   */
  resolveOwner(
    rawOwnerId: string | null | undefined,
    rawOwnerName: string | null | undefined
  ): { ownerId: string | null; ownerName: string | null } {
    if (!rawOwnerId && !rawOwnerName) {
      return { ownerId: null, ownerName: null };
    }

    if (this.identityResolver) {
      if (rawOwnerId) {
        const byId = this.identityResolver.resolveIdentity(rawOwnerId);
        if (byId.status === "RESOLVED" && byId.canonicalPersonId) {
          return { ownerId: byId.canonicalPersonId, ownerName: byId.displayName ?? rawOwnerName ?? null };
        }
      }
      if (rawOwnerName) {
        const byName = this.identityResolver.resolveIdentity(rawOwnerName);
        if (byName.status === "RESOLVED" && byName.canonicalPersonId) {
          return { ownerId: byName.canonicalPersonId, ownerName: byName.displayName ?? rawOwnerName ?? null };
        }
      }
    }

    // Conservative: use raw owner ID or name without forcing ambiguous merge
    return {
      ownerId: rawOwnerId ?? rawOwnerName ?? null,
      ownerName: rawOwnerName ?? rawOwnerId ?? null,
    };
  }

  /**
   * Computes a deterministic SHA-256 content fingerprint for an observation.
   * Irrelevant formatting differences (spaces, CRLF, timestamp updates without field edits)
   * produce identical hashes to guarantee zero false positives.
   * Preserves baseline values for unobserved fields to prevent destructive normalization.
   */
  computeSnapshotHash(
    observation: ExternalTaskObservation,
    baseline?: NotionTaskSnapshot | CanonicalTask | null
  ): string {
    const rawStatus = observation.status !== undefined
      ? observation.status
      : baseline?.status ?? "PROPOSED";
    const normalizedStatus = this.normalizeStatus(rawStatus);

    const rawDue = observation.dueDate !== undefined
      ? observation.dueDate
      : (baseline as any)?.dueDate ?? null;
    const normalizedDue = this.normalizeDueDate(rawDue);

    const rawPriority = observation.priority !== undefined
      ? observation.priority
      : baseline?.priority ?? "MEDIUM";
    const normalizedPriority = this.normalizePriority(rawPriority);

    const rawTitle = observation.title !== undefined
      ? observation.title
      : baseline?.title ?? "";
    const normalizedTitle = this.normalizeTitle(rawTitle);

    const rawDesc = observation.description !== undefined
      ? observation.description
      : baseline?.description ?? null;
    const normalizedDesc = this.normalizeDescription(rawDesc);

    let ownerId: string | null = null;
    if (observation.ownerId !== undefined || observation.ownerName !== undefined) {
      const resolved = this.resolveOwner(observation.ownerId, observation.ownerName);
      ownerId = resolved.ownerId;
    } else {
      ownerId = (baseline as any)?.ownerId ?? (baseline as any)?.primaryOwnerId ?? null;
    }

    const isArchived = observation.isArchived !== undefined
      ? Boolean(observation.isArchived)
      : (baseline as any)?.isArchived ? Boolean((baseline as any).isArchived) : false;

    const payload = {
      pageId: observation.pageId,
      title: normalizedTitle,
      status: normalizedStatus,
      ownerId,
      dueDate: normalizedDue,
      priority: normalizedPriority,
      description: normalizedDesc,
      isArchived,
    };

    return crypto.createHash("sha256").update(deterministicStringify(payload)).digest("hex");
  }

  /**
   * Performs field-level diffing between previously observed snapshot (or canonical task)
   * and newly observed Notion state.
   */
  diffObservation(
    observation: ExternalTaskObservation,
    previousSnapshot: NotionTaskSnapshot | null,
    canonicalTaskId: string,
    canonicalTask?: CanonicalTask | null
  ): ExternalTaskDiff {
    const baseline = previousSnapshot ?? canonicalTask ?? null;
    const newHash = this.computeSnapshotHash(observation, baseline);
    const observedAt = observation.observedAt ?? new Date().toISOString();

    // Fast-path: if hashes match, there are absolutely no field-level changes
    if (previousSnapshot && previousSnapshot.snapshotHash === newHash) {
      return {
        pageId: observation.pageId,
        canonicalTaskId,
        hasChanges: false,
        changes: [],
        newSnapshotHash: newHash,
        isNewObservation: false,
        observedAt,
      };
    }

    const changes: ExternalTaskFieldChange[] = [];

    // If this is the very first time we observe this task snapshot and no canonical task exists
    if (!previousSnapshot && !canonicalTask) {
      const newStatus = this.normalizeStatus(observation.status);
      const newTitle = this.normalizeTitle(observation.title);
      const newDue = this.normalizeDueDate(observation.dueDate);
      const newDesc = this.normalizeDescription(observation.description);
      const { ownerId: newOwnerId, ownerName: newOwnerName } = this.resolveOwner(
        observation.ownerId,
        observation.ownerName
      );

      changes.push({
        field: "status",
        changeType: "STATUS_CHANGE",
        oldValue: null,
        newValue: newStatus,
      });
      if (newTitle) {
        changes.push({
          field: "title",
          changeType: "TITLE_CHANGE",
          oldValue: null,
          newValue: newTitle,
        });
      }
      if (newOwnerId) {
        changes.push({
          field: "ownerId",
          changeType: "OWNER_CHANGE",
          oldValue: null,
          newValue: newOwnerId,
          newDisplay: newOwnerName ?? undefined,
        });
      }
      if (newDue) {
        changes.push({
          field: "dueDate",
          changeType: "DEADLINE_CHANGE",
          oldValue: null,
          newValue: newDue,
        });
      }
      if (newDesc) {
        changes.push({
          field: "description",
          changeType: "DESCRIPTION_CHANGE",
          oldValue: null,
          newValue: newDesc,
        });
      }
      return {
        pageId: observation.pageId,
        canonicalTaskId,
        hasChanges: true,
        changes,
        newSnapshotHash: newHash,
        isNewObservation: true,
        observedAt,
      };
    }

    // Previous normalized values (from snapshot or canonical baseline)
    const oldTitle = previousSnapshot ? (previousSnapshot.title ?? "") : (canonicalTask?.title ?? "");
    const oldStatus = (previousSnapshot ? previousSnapshot.status : canonicalTask?.status) as CanonicalTaskStatus;
    const oldDue = previousSnapshot ? (previousSnapshot.dueDate ?? null) : (canonicalTask?.dueDate ?? null);
    const oldPriority = (previousSnapshot ? previousSnapshot.priority : canonicalTask?.priority) ?? "MEDIUM";
    const oldDesc = previousSnapshot ? (previousSnapshot.description ?? null) : (canonicalTask?.description ?? null);
    const oldOwnerId = previousSnapshot ? (previousSnapshot.ownerId ?? null) : (canonicalTask?.primaryOwnerId ?? null);
    const oldOwnerName = previousSnapshot?.ownerName ?? null;
    const oldArchived = previousSnapshot ? Boolean(previousSnapshot.isArchived) : false;

    // 1. Title Diff (only if title was observed)
    if (observation.title !== undefined) {
      const newTitle = this.normalizeTitle(observation.title);
      if (newTitle && oldTitle && newTitle !== oldTitle) {
        changes.push({
          field: "title",
          changeType: "TITLE_CHANGE",
          oldValue: oldTitle,
          newValue: newTitle,
        });
      }
    }

    // 2. Status Diff (only if status was observed)
    if (observation.status !== undefined) {
      const newStatus = this.normalizeStatus(observation.status);
      if (newStatus !== oldStatus) {
        changes.push({
          field: "status",
          changeType: "STATUS_CHANGE",
          oldValue: oldStatus,
          newValue: newStatus,
        });
      }
    }

    // 3. Owner Diff (only if ownerId or ownerName was observed)
    if (observation.ownerId !== undefined || observation.ownerName !== undefined) {
      const { ownerId: newOwnerId, ownerName: newOwnerName } = this.resolveOwner(
        observation.ownerId,
        observation.ownerName
      );
      if (newOwnerId !== oldOwnerId) {
        changes.push({
          field: "ownerId",
          changeType: "OWNER_CHANGE",
          oldValue: oldOwnerId,
          newValue: newOwnerId,
          oldDisplay: oldOwnerName,
          newDisplay: newOwnerName,
        });
      }
    }

    // 4. Deadline Diff (only if dueDate was observed)
    if (observation.dueDate !== undefined) {
      const newDue = this.normalizeDueDate(observation.dueDate);
      if (newDue !== oldDue) {
        changes.push({
          field: "dueDate",
          changeType: "DEADLINE_CHANGE",
          oldValue: oldDue,
          newValue: newDue,
        });
      }
    }

    // 5. Priority Diff (only if priority was observed)
    if (observation.priority !== undefined) {
      const newPriority = this.normalizePriority(observation.priority);
      if (newPriority !== oldPriority) {
        changes.push({
          field: "priority",
          changeType: "PRIORITY_CHANGE",
          oldValue: oldPriority,
          newValue: newPriority,
        });
      }
    }

    // 6. Description Diff (only if description was observed)
    if (observation.description !== undefined) {
      const newDesc = this.normalizeDescription(observation.description);
      if (newDesc !== oldDesc) {
        changes.push({
          field: "description",
          changeType: "DESCRIPTION_CHANGE",
          oldValue: oldDesc,
          newValue: newDesc,
        });
      }
    }

    // 7. Archived / Deleted Diff (only if isArchived was observed)
    if (observation.isArchived !== undefined) {
      const newArchived = Boolean(observation.isArchived);
      if (newArchived !== oldArchived) {
        changes.push({
          field: "isArchived",
          changeType: newArchived ? "ARCHIVED" : "UNARCHIVED",
          oldValue: String(oldArchived),
          newValue: String(newArchived),
        });
      }
    }

    return {
      pageId: observation.pageId,
      canonicalTaskId,
      hasChanges: changes.length > 0,
      changes,
      newSnapshotHash: newHash,
      isNewObservation: false,
      observedAt,
    };
  }
}
