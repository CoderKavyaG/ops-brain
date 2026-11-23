import crypto from "crypto";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type { OperationalDecision } from "../contracts/operational-memory.js";
import { calculateTokenSimilarity, normalizeTaskTitle } from "./task-continuity-engine.js";

export type DecisionRelationOutcome =
  | "NEW_DECISION"
  | "CONFIRMED"
  | "AMENDED"
  | "SUPERSEDED"
  | "CONTRADICTED"
  | "REQUIRES_REVIEW";

export interface DecisionEvaluationResult {
  decisionId: string;
  outcome: DecisionRelationOutcome;
  relatedDecisionId?: string;
  confidence: number;
  reason: string;
  requiresHumanReview: boolean;
  affectedProjectId?: string | null;
}

/**
 * Normalizes decision text for matching and topic extraction.
 */
export function normalizeDecisionText(rawText: string): string {
  return normalizeTaskTitle(rawText);
}

/**
 * Cross-Meeting Decision Continuity & Conflict Tracking Engine.
 *
 * Implements:
 * - Persistent decision tracking across meetings
 * - Semantic topic detection between prior and new decisions
 * - Conflict, amendment, and supersession detection
 * - Protection against silently overwriting historical decisions
 */
export class DecisionTracker {
  constructor(private memory: OperationalMemory) {}

  /**
   * Evaluates a newly extracted decision from a meeting against prior operational decisions.
   */
  evaluateDecision(decisionInput: {
    decisionText: string;
    decisionDate?: string | null;
    projectId?: string | null;
    decisionMakerIds?: string[];
    sourceMeetingId: string;
    evidenceQuote: string;
    confidence?: number;
  }): { decision: OperationalDecision; evaluation: DecisionEvaluationResult } {
    const normText = normalizeDecisionText(decisionInput.decisionText);
    const allDecisions = this.memory.getAllDecisions();

    // Check for existing related decisions
    let mostSimilar: OperationalDecision | null = null;
    let highestSim = 0;

    for (const d of allDecisions) {
      // Prioritize same project if specified
      const sameProject = d.projectId && decisionInput.projectId ? d.projectId === decisionInput.projectId : true;
      
      const tokensA = new Set(normText.split(/\s+/).filter(Boolean));
      const tokensB = new Set(d.normalizedText.split(/\s+/).filter(Boolean));
      let sharedCount = 0;
      for (const t of tokensA) {
        if (tokensB.has(t)) sharedCount++;
      }
      const unionSize = tokensA.size + tokensB.size - sharedCount;
      const jaccard = unionSize > 0 ? sharedCount / unionSize : 0;
      const overlapCoeff = Math.min(tokensA.size, tokensB.size) > 0 ? sharedCount / Math.min(tokensA.size, tokensB.size) : 0;
      const score = Math.max(jaccard, overlapCoeff);

      if (sameProject && (sharedCount >= 2 || jaccard >= 0.35 || overlapCoeff >= 0.4)) {
        if (score > highestSim) {
          highestSim = score;
          mostSimilar = d;
        }
      }
    }

    const decisionId = `dec-${crypto.createHash("sha256").update(`${decisionInput.sourceMeetingId}:${decisionInput.decisionText}`).digest("hex").slice(0, 12)}`;
    const now = new Date().toISOString();

    let outcome: DecisionRelationOutcome = "NEW_DECISION";
    let relatedDecisionId: string | undefined = undefined;
    let reason = "New organizational decision recorded.";
    let requiresReview = false;
    let status: OperationalDecision["status"] = "ACTIVE";
    let supersededById: string | null = null;
    let conflictWithId: string | null = null;

    if (mostSimilar && highestSim >= 0.35) {
      relatedDecisionId = mostSimilar.id;
      const evidenceLower = decisionInput.evidenceQuote.toLowerCase();
      const textLower = decisionInput.decisionText.toLowerCase();
      const priorTextLower = mostSimilar.decisionText.toLowerCase();

      // Check for contradiction / conflict words
      const hasConflictKeywords =
        evidenceLower.includes("instead of") ||
        evidenceLower.includes("change of plan") ||
        evidenceLower.includes("moved from") ||
        evidenceLower.includes("revising") ||
        evidenceLower.includes("replaces") ||
        textLower.includes("instead of") ||
        textLower.includes("postpone") ||
        textLower.includes("delay");

      if (highestSim >= 0.9) {
        // Nearly identical decision repeated
        outcome = "CONFIRMED";
        reason = `Decision confirms prior decision from meeting '${mostSimilar.sourceMeetingId}'.`;
      } else if (hasConflictKeywords || highestSim >= 0.7) {
        // Topic matches but text differs significantly
        // Detect date conflicts (e.g. December vs January) or value conflicts
        const datesInPrior = priorTextLower.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|q1|q2|q3|q4)\b/gi);
        const datesInNew = textLower.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|q1|q2|q3|q4)\b/gi);

        const hasDivergentDates = datesInPrior && datesInNew && datesInPrior[0].toLowerCase() !== datesInNew[0].toLowerCase();

        if (hasDivergentDates || hasConflictKeywords) {
          outcome = "SUPERSEDED";
          reason = `New decision supersedes prior decision '${mostSimilar.decisionText}' (detected date/value adjustment).`;
          supersededById = null; // this new one supersedes the old one
          conflictWithId = mostSimilar.id;

          // Update prior decision status in memory to SUPERSEDED
          this.memory.upsertDecision({
            ...mostSimilar,
            status: "SUPERSEDED",
            supersededById: decisionId,
          });
        } else {
          // Ambiguous overlap
          outcome = "AMENDED";
          reason = `Decision amends or refines previous decision '${mostSimilar.decisionText}'.`;
          requiresReview = true;
        }
      } else {
        outcome = "REQUIRES_REVIEW";
        reason = `Decision partially overlaps with prior decision '${mostSimilar.decisionText}'. Review recommended.`;
        requiresReview = true;
      }
    }

    const decisionRecord: OperationalDecision = {
      id: decisionId,
      decisionText: decisionInput.decisionText,
      normalizedText: normText,
      status,
      decisionMakerIds: decisionInput.decisionMakerIds ?? [],
      projectId: decisionInput.projectId ?? null,
      sourceMeetingId: decisionInput.sourceMeetingId,
      evidenceQuote: decisionInput.evidenceQuote,
      decisionDate: decisionInput.decisionDate ?? null,
      supersededById,
      conflictWithId,
      confidence: decisionInput.confidence ?? 1.0,
      createdAt: now,
      updatedAt: now,
    };

    this.memory.upsertDecision(decisionRecord);

    return {
      decision: decisionRecord,
      evaluation: {
        decisionId,
        outcome,
        relatedDecisionId,
        confidence: decisionInput.confidence ?? 1.0,
        reason,
        requiresHumanReview: requiresReview,
        affectedProjectId: decisionInput.projectId,
      },
    };
  }
}

