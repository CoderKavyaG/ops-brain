import { describe, it, expect } from "vitest";
import { NotionBlockParser } from "../../../src/integrations/notion/block-parser.js";
import {
  sampleNormalNotesBlocks,
  sampleTranscriptBlocks,
  sampleNestedBlocks,
  sampleUnsupportedAndRichBlocks,
  sampleNativeMeetingNotesBlockReady,
  sampleLegacyTranscriptionBlockReady,
} from "../../fixtures/notion-fixtures.js";

describe("NotionBlockParser", () => {
  const parser = new NotionBlockParser();

  it("parses normal meeting notes with headings, paragraphs, and to-do blocks", () => {
    const result = parser.parseBlocks(sampleNormalNotesBlocks);

    expect(result.totalBlocksProcessed).toBe(3);
    expect(result.unsupportedBlocksSkipped).toBe(0);
    expect(result.plainText).toContain("# Meeting Summary & Action Items");
    expect(result.plainText).toContain(
      "Alice agreed to complete the database schema migration by 2026-11-24."
    );
    expect(result.plainText).toContain(
      "[ ] Finalize schema PR before testing"
    );
    expect(result.provenance).toHaveLength(3);
    expect(result.provenance[0].blockType).toBe("heading_1");
    expect(result.provenance[1].blockType).toBe("paragraph");
    expect(result.provenance[2].blockType).toBe("to_do");
  });

  it("extracts speaker attribution and timestamps when available in transcript blocks", () => {
    const result = parser.parseBlocks(sampleTranscriptBlocks);

    expect(result.provenance).toHaveLength(3);
    // Speaker 1
    const p1 = result.provenance[1];
    expect(p1.speaker).toBe("Alice Smith");
    expect(p1.timestamp).toBe("00:04:12");
    expect(p1.isTranscript).toBe(true);

    // Speaker 2
    const p2 = result.provenance[2];
    expect(p2.speaker).toBe("Bob Jones");
    expect(p2.timestamp).toBe("00:05:40");
    expect(p2.isTranscript).toBe(true);
  });

  it("handles nested blocks (toggle and indented children) without duplicating text", () => {
    const result = parser.parseBlocks(sampleNestedBlocks);

    expect(result.totalBlocksProcessed).toBe(4);
    expect(result.provenance).toHaveLength(4);

    expect(result.plainText).toContain("> Full Discussion Transcript");
    expect(result.plainText).toContain(
      'Alice: "I will finish the database schema migration by next Tuesday."'
    );
    expect(result.plainText).toContain(
      "Bob will review security checklist once migration is done."
    );

    expect(result.provenance[0].indentLevel).toBe(0);
    expect(result.provenance[1].indentLevel).toBe(1);
    expect(result.provenance[2].indentLevel).toBe(1);
    expect(result.provenance[3].indentLevel).toBe(2);
  });

  it("detects and parses modern Notion AI meeting_notes block (API 2026-03-11)", () => {
    const result = parser.parseBlocks([sampleNativeMeetingNotesBlockReady]);

    expect(result.totalBlocksProcessed).toBe(1);
    expect(result.nativeMeetingNotes).toBeDefined();
    expect(result.nativeMeetingNotes?.blockType).toBe("meeting_notes");
    expect(result.nativeMeetingNotes?.data.title).toBe(
      "Sprint Planning & Infra Architecture"
    );
    expect(result.nativeMeetingNotes?.data.status).toBe("notes_ready");
    expect(result.nativeMeetingNotes?.data.transcript_block_id).toBe(
      "blk-transcript-container-1"
    );
    expect(result.plainText).toContain(
      "[Meeting Notes: Sprint Planning & Infra Architecture (Status: notes_ready)]"
    );
  });

  it("detects and parses legacy Notion transcription block (API 2022-06-28)", () => {
    const result = parser.parseBlocks([sampleLegacyTranscriptionBlockReady]);

    expect(result.totalBlocksProcessed).toBe(1);
    expect(result.nativeMeetingNotes).toBeDefined();
    expect(result.nativeMeetingNotes?.blockType).toBe("transcription");
    expect(result.nativeMeetingNotes?.data.title).toBe(
      "Legacy Infrastructure Review"
    );
    expect(result.nativeMeetingNotes?.data.status).toBe("notes_ready");
    expect(result.nativeMeetingNotes?.data.transcript_block_id).toBe(
      "blk-transcript-container-legacy"
    );
  });

  it("safely skips unsupported block types (image, divider, code) with diagnostics", () => {
    const result = parser.parseBlocks(sampleUnsupportedAndRichBlocks);

    expect(result.totalBlocksProcessed).toBe(5);
    expect(result.unsupportedBlocksSkipped).toBe(3);

    expect(result.plainText).toContain(
      "[Note: Important: Team will execute the portal launch milestone on 2026-12-10.]"
    );
    expect(result.plainText).toContain(
      '"Consensus reached: Vikram will lead the backend API schema by Friday."'
    );

    const warnings = result.diagnostics.filter((d) => d.level === "INFO");
    expect(warnings.length).toBe(3);
    expect(warnings[0].message).toContain("divider");
    expect(warnings[1].message).toContain("image");
    expect(warnings[2].message).toContain("code");
  });

  it("handles empty blocks list cleanly", () => {
    const result = parser.parseBlocks([]);

    expect(result.totalBlocksProcessed).toBe(0);
    expect(result.unsupportedBlocksSkipped).toBe(0);
    expect(result.plainText).toBe("");
    expect(result.transcriptContent).toBe("");
    expect(result.provenance).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(0);
  });
});
