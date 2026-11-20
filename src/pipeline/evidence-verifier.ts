export interface EvidenceVerificationResult {
  sourceQuote: string;
  evidenceFound: boolean;
  verifiedInSource: boolean; // Backward-compatible alias for evidenceFound
  semanticSupport: "NOT_EVALUATED" | "CONFIRMED" | "CONTRADICTED";
  reason: string | null;
  limitations: string;
}

/**
 * Deterministically verifies that an evidence quote exists within the original meeting content.
 *
 * Semantic Disclosures:
 * - What this verifier CAN establish:
 *   1. Verbatim and normalized textual provenance: confirms that the character sequence exists
 *      in the meeting notes, preventing hallucinated quotes.
 *   2. Rejects empty or whitespace quotes.
 * - What this verifier CANNOT establish:
 *   1. Substring presence does NOT prove affirmative task commitment or semantic intent
 *      (e.g., "We agreed NOT to update the website" matches the substring "update the website",
 *      even though the transcript explicitly rejected the task).
 *   2. Substring presence does not evaluate speaker credibility or decision authority.
 *   3. Semantic commitment support is explicitly marked 'NOT_EVALUATED' at this stage.
 */
export function verifyEvidenceQuote(
  meetingContent: string,
  evidenceQuote: string
): EvidenceVerificationResult {
  const trimmedQuote = evidenceQuote.trim();
  const limitations =
    "Verified textual provenance only. Substring presence does not evaluate semantic agreement, negation, or task commitment.";

  if (trimmedQuote === "") {
    return {
      sourceQuote: evidenceQuote,
      evidenceFound: false,
      verifiedInSource: false,
      semanticSupport: "NOT_EVALUATED",
      reason: "Evidence quote is empty",
      limitations,
    };
  }

  const normalize = (text: string) =>
    text.replace(/\s+/g, " ").trim().toLowerCase();

  const normalizedContent = normalize(meetingContent);
  const normalizedQuote = normalize(trimmedQuote);

  const found = normalizedContent.includes(normalizedQuote);
  if (found) {
    return {
      sourceQuote: trimmedQuote,
      evidenceFound: true,
      verifiedInSource: true,
      semanticSupport: "NOT_EVALUATED",
      reason: null,
      limitations,
    };
  }

  return {
    sourceQuote: trimmedQuote,
    evidenceFound: false,
    verifiedInSource: false,
    semanticSupport: "NOT_EVALUATED",
    reason: `Evidence quote "${trimmedQuote}" could not be verified in the source meeting text`,
    limitations,
  };
}
