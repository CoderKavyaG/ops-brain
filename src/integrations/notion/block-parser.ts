import type {
  NotionBlockObject,
  NotionRichTextItem,
  ParsedBlockContent,
  BlockProvenance,
} from "./types.js";

/**
 * Regex pattern for speaker attribution and timestamps.
 * Supports:
 *  - 'Alice: "I will deploy the fix"'
 *  - 'Alice Smith [10:14]: Let us review'
 *  - 'Alice Smith (10:14): Let us review'
 *  - '[00:15:30] Bob: Database migration is done'
 *  - '(05:22) Vikram: Confirmed'
 *  - 'Consensus: Team will execute launch'
 */
const SPEAKER_TIMESTAMP_REGEX =
  /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*|\((\d{1,2}:\d{2}(?::\d{2})?)\)\s*)?([A-Za-z0-9_\s\.\-]{2,40}?)(?:\s*\[(\d{1,2}:\d{2}(?::\d{2})?)\]|\s*\((\d{1,2}:\d{2}(?::\d{2})?)\))?\s*:\s*(.*)$/s;

const TRANSCRIPT_SECTION_HEADER_REGEX =
  /^(?:meeting\s+)?transcripts?|recording|audio\s+transcript|live\s+transcript/i;

const NOTES_SECTION_HEADER_REGEX =
  /^notes|meeting\s+notes|agenda|summary|overview|action\s+items/i;

/**
 * Extracts concatenated plain text from a Notion rich text array.
 */
export function extractPlainTextFromRichText(
  richTextArray?: NotionRichTextItem[]
): string {
  if (!richTextArray || !Array.isArray(richTextArray)) {
    return "";
  }
  return richTextArray.map((item) => item.plain_text || "").join("");
}

/**
 * Parses Notion block trees into structured text with speaker provenance,
 * section classification (transcript vs notes), and diagnostic tracking.
 */
export class NotionBlockParser {
  /**
   * Parses an array of Notion blocks (which may contain nested child blocks).
   */
  parseBlocks(blocks: NotionBlockObject[]): ParsedBlockContent {
    const provenance: BlockProvenance[] = [];
    const diagnostics: ParsedBlockContent["diagnostics"] = [];
    let totalBlocks = 0;
    let unsupportedSkipped = 0;

    let inTranscriptSection = false;
    let foundExplicitTranscriptSection = false;
    let nativeMeetingNotes: ParsedBlockContent["nativeMeetingNotes"] | undefined;

    // First pass: check for native meeting_notes / transcription block or dedicated heading
    for (const b of blocks) {
      if (b.type === "meeting_notes" && b.meeting_notes) {
        nativeMeetingNotes = {
          blockId: b.id,
          blockType: "meeting_notes",
          data: b.meeting_notes,
        };
      } else if (b.type === "transcription" && b.transcription) {
        nativeMeetingNotes = {
          blockId: b.id,
          blockType: "transcription",
          data: b.transcription,
        };
      }

      if (b.type === "heading_1" || b.type === "heading_2" || b.type === "heading_3") {
        const hText = this.getBlockText(b).trim();
        if (TRANSCRIPT_SECTION_HEADER_REGEX.test(hText)) {
          foundExplicitTranscriptSection = true;
        }
      }
    }

    const traverse = (blockList: NotionBlockObject[], indentLevel = 0) => {
      for (const block of blockList) {
        totalBlocks++;
        const type = block.type;

        // Check for section boundary headings
        if (type === "heading_1" || type === "heading_2" || type === "heading_3") {
          const hText = this.getBlockText(block).trim();
          if (TRANSCRIPT_SECTION_HEADER_REGEX.test(hText)) {
            inTranscriptSection = true;
          } else if (NOTES_SECTION_HEADER_REGEX.test(hText) && foundExplicitTranscriptSection) {
            inTranscriptSection = false;
          }
        }

        const isTranscriptBlock = foundExplicitTranscriptSection
          ? inTranscriptSection
          : true; // If no explicit section division, consider all notes/transcript unified

        const blockText = this.extractBlockRepresentation(block, indentLevel);

        if (blockText !== null) {
          const cleanText = blockText.trim();
          if (cleanText.length > 0) {
            // Check for speaker and timestamp
            const speakerInfo = this.extractSpeakerAndTimestamp(cleanText);

            provenance.push({
              blockId: block.id,
              blockType: type,
              rawText: cleanText,
              speaker: speakerInfo.speaker,
              timestamp: speakerInfo.timestamp,
              isTranscript: isTranscriptBlock,
              indentLevel,
            });
          }
        } else {
          // Unsupported or structural-only block type
          unsupportedSkipped++;
          diagnostics.push({
            level: "INFO",
            message: `Skipped unsupported or non-text block type: ${type}`,
            blockId: block.id,
            blockType: type,
          });
        }

        // Recursively traverse children if present (e.g. toggle, nested list item)
        if (block.children && Array.isArray(block.children) && block.children.length > 0) {
          traverse(block.children, indentLevel + 1);
        }
      }
    };

    traverse(blocks, 0);

    // Assemble unified plain text, transcript content, and notes content
    const plainTextLines: string[] = [];
    const transcriptLines: string[] = [];
    const notesLines: string[] = [];

    for (const p of provenance) {
      plainTextLines.push(p.rawText);
      if (p.isTranscript) {
        transcriptLines.push(p.rawText);
      } else {
        notesLines.push(p.rawText);
      }
    }

    const plainText = plainTextLines.join("\n");
    const transcriptContent = transcriptLines.length > 0 ? transcriptLines.join("\n") : plainText;
    const notesContent = notesLines.join("\n");

    return {
      plainText,
      transcriptContent,
      notesContent,
      provenance,
      nativeMeetingNotes,
      totalBlocksProcessed: totalBlocks,
      unsupportedBlocksSkipped: unsupportedSkipped,
      diagnostics,
    };
  }

  /**
   * Retrieves text from standard rich_text fields for a block.
   */
  private getBlockText(block: NotionBlockObject): string {
    const type = block.type as keyof NotionBlockObject;
    const prop = block[type] as { rich_text?: NotionRichTextItem[] } | undefined;
    if (prop && prop.rich_text) {
      return extractPlainTextFromRichText(prop.rich_text);
    }
    return "";
  }

  /**
   * Formats a single block into its textual representation.
   * Returns null if the block type is unsupported or purely non-textual.
   */
  private extractBlockRepresentation(
    block: NotionBlockObject,
    indentLevel: number
  ): string | null {
    const indent = "  ".repeat(indentLevel);
    switch (block.type) {
      case "paragraph": {
        const text = extractPlainTextFromRichText(block.paragraph?.rich_text);
        return text ? `${indent}${text}` : "";
      }
      case "heading_1": {
        const text = extractPlainTextFromRichText(block.heading_1?.rich_text);
        return text ? `${indent}# ${text}` : "";
      }
      case "heading_2": {
        const text = extractPlainTextFromRichText(block.heading_2?.rich_text);
        return text ? `${indent}## ${text}` : "";
      }
      case "heading_3": {
        const text = extractPlainTextFromRichText(block.heading_3?.rich_text);
        return text ? `${indent}### ${text}` : "";
      }
      case "bulleted_list_item": {
        const text = extractPlainTextFromRichText(
          block.bulleted_list_item?.rich_text
        );
        return text ? `${indent}- ${text}` : "";
      }
      case "numbered_list_item": {
        const text = extractPlainTextFromRichText(
          block.numbered_list_item?.rich_text
        );
        return text ? `${indent}1. ${text}` : "";
      }
      case "to_do": {
        const text = extractPlainTextFromRichText(block.to_do?.rich_text);
        const check = block.to_do?.checked ? "[x]" : "[ ]";
        return text ? `${indent}${check} ${text}` : "";
      }
      case "toggle": {
        const text = extractPlainTextFromRichText(block.toggle?.rich_text);
        return text ? `${indent}> ${text}` : "";
      }
      case "quote": {
        const text = extractPlainTextFromRichText(block.quote?.rich_text);
        return text ? `${indent}"${text}"` : "";
      }
      case "callout": {
        const text = extractPlainTextFromRichText(block.callout?.rich_text);
        return text ? `${indent}[Note: ${text}]` : "";
      }
      case "meeting_notes": {
        const data = block.meeting_notes;
        return data
          ? `${indent}[Meeting Notes: ${data.title ?? "Untitled"} (Status: ${data.status})]`
          : "";
      }
      case "transcription": {
        const data = block.transcription;
        return data
          ? `${indent}[Meeting Notes: ${data.title ?? "Untitled"} (Status: ${data.status})]`
          : "";
      }
      case "child_page":
      case "child_database":
        // Sub-pages or databases are referenced as titles, not parsed as inline text
        return null;
      default:
        // Unsupported types: image, video, file, divider, code, table, embed, bookmark, etc.
        return null;
    }
  }

  /**
   * Detects speaker attribution and timestamp from line text.
   */
  private extractSpeakerAndTimestamp(text: string): {
    speaker?: string;
    timestamp?: string;
  } {
    // Strip markdown formatting symbols like "- ", "> ", "# ", quotes
    const clean = text.replace(/^[-*#>]+\s*|^\[(?:x|\s)\]\s*|^"|"\s*$/g, "").trim();

    const match = SPEAKER_TIMESTAMP_REGEX.exec(clean);
    if (match) {
      const leadingTs = match[1] ?? match[2];
      const speakerCandidate = match[3]?.trim();
      const trailingTs = match[4] ?? match[5];

      // Avoid matching generic terms or common non-speaker words
      const excludedWords = new Set(["note", "http", "https", "task", "status", "todo"]);
      if (speakerCandidate && !excludedWords.has(speakerCandidate.toLowerCase())) {
        return {
          speaker: speakerCandidate,
          timestamp: leadingTs ?? trailingTs,
        };
      }
    }

    return {};
  }
}
