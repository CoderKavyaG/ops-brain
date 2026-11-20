import type {
  MeetingInput,
  TeamMember,
  Project,
  RawExtractionResult,
} from "../../src/contracts/index.js";

/**
 * Fictional D2C Brand: Lumina Botanicals (Clean Skincare)
 * Realistic Holiday 2026 Campaign Launch Sync
 */

export const luminaTeamDirectory: TeamMember[] = [
  {
    id: "usr-maya",
    name: "Maya Patel",
    email: "maya.patel@luminabotanicals.com",
    role: "Creative Director",
    aliases: ["Maya", "MP", "creative lead"],
  },
  {
    id: "usr-liam",
    name: "Liam Chen",
    email: "liam.chen@luminabotanicals.com",
    role: "Full Stack Engineer",
    aliases: ["Liam", "LC", "web lead"],
  },
  {
    id: "usr-sofia",
    name: "Sofia Rodriguez",
    email: "sofia.rodriguez@luminabotanicals.com",
    role: "QA Lead",
    aliases: ["Sofia", "SR", "qa lead"],
  },
  {
    id: "usr-noah",
    name: "Noah Williams",
    email: "noah.williams@luminabotanicals.com",
    role: "Content Strategist",
    aliases: ["Noah", "NW"],
  },
  // Two Alexes for testing ambiguous owner resolution
  {
    id: "usr-alex-r",
    name: "Alex Rivera",
    email: "alex.rivera@luminabotanicals.com",
    role: "Product Designer",
    aliases: ["Alex"],
  },
  {
    id: "usr-alex-z",
    name: "Alex Zhang",
    email: "alex.zhang@luminabotanicals.com",
    role: "Marketing Specialist",
    aliases: ["Alex"],
  },
];

export const luminaProjectDirectory: Project[] = [
  {
    id: "proj-holiday-26",
    name: "Lumina Holiday Launch 2026",
    code: "HOLIDAY-26",
    aliases: ["holiday launch", "winter campaign", "holiday drop"],
    description: "Winter skincare gift set e-commerce launch",
  },
];

export const luminaMeetingInput: MeetingInput = {
  id: "meet-lumina-holiday-sync",
  title: "Lumina Botanicals - Holiday Campaign Website Sprint Sync",
  meetingDate: "2026-11-20T14:00:00Z", // Friday Nov 20, 2026
  timezone: "America/New_York",
  attendees: [
    "Maya Patel",
    "Liam Chen",
    "Sofia Rodriguez",
    "Noah Williams",
  ],
  content: `
Lumina Botanicals Holiday Sprint Sync Notes:

Maya confirmed: "Maya will deliver the high-res product photography for the winter sets by Nov 25, 2026."
Noah agreed: "Noah will finalize the e-commerce website copy by tomorrow, but copy requires the product photography first."
Liam stated: "Liam will build the holiday landing page and cart integrations by 2026-11-28, once website copy is ready."
Sofia committed: "Sofia will run comprehensive QA and cross-browser testing on staging by 2026-12-02, which blocks on website development."
Team consensus: "The team will execute the production website launch milestone on 2026-12-05 after QA signoff is complete."

All tasks belong to the holiday launch project.
  `.trim(),
};

/**
 * Expected raw extraction output for Lumina Botanicals meeting.
 */
export const luminaRawExtraction: RawExtractionResult = {
  tasks: [
    {
      tempId: "T1",
      title: "Deliver high-res product photography",
      description: "Produce and retouch studio photography for winter sets",
      rawOwner: "Maya",
      rawDueDate: "Nov 25, 2026",
      rawProject: "holiday launch",
      rawDependencies: [],
      evidenceQuote:
        "Maya will deliver the high-res product photography for the winter sets by Nov 25, 2026.",
      confidence: "HIGH",
    },
    {
      tempId: "T2",
      title: "Finalize e-commerce website copy",
      description: "Write headlines and product copy for holiday landing page",
      rawOwner: "Noah",
      rawDueDate: "tomorrow",
      rawProject: "holiday launch",
      rawDependencies: [
        {
          taskReference: "T1",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "copy requires the product photography first",
        },
      ],
      evidenceQuote:
        "Noah will finalize the e-commerce website copy by tomorrow, but copy requires the product photography first.",
      confidence: "HIGH",
    },
    {
      tempId: "T3",
      title: "Build holiday landing page and cart integrations",
      description: "Frontend development and Shopify integration",
      rawOwner: "Liam",
      rawDueDate: "2026-11-28",
      rawProject: "holiday launch",
      rawDependencies: [
        {
          taskReference: "T2",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "once website copy is ready",
        },
      ],
      evidenceQuote:
        "Liam will build the holiday landing page and cart integrations by 2026-11-28, once website copy is ready.",
      confidence: "HIGH",
    },
    {
      tempId: "T4",
      title: "Execute QA and cross-browser testing",
      description: "Cross-device, cart and checkout end-to-end testing",
      rawOwner: "Sofia",
      rawDueDate: "2026-12-02",
      rawProject: "holiday launch",
      rawDependencies: [
        {
          taskReference: "T3",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "which blocks on website development",
        },
      ],
      evidenceQuote:
        "Sofia will run comprehensive QA and cross-browser testing on staging by 2026-12-02, which blocks on website development.",
      confidence: "HIGH",
    },
    {
      tempId: "T5",
      title: "Execute production website launch milestone",
      description: "DNS flip and holiday sale go-live",
      rawOwner: null, // Team consensus, unassigned individual
      rawDueDate: "2026-12-05",
      rawProject: "holiday launch",
      rawDependencies: [
        {
          taskReference: "T4",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "after QA signoff is complete",
        },
      ],
      evidenceQuote:
        "The team will execute the production website launch milestone on 2026-12-05 after QA signoff is complete.",
      confidence: "HIGH",
    },
  ],
};

/**
 * Negative scenarios fixture: Ambiguous owner, ambiguous date, unknown dependency, and hallucinated quote.
 */
export const negativeMeetingInput: MeetingInput = {
  id: "meet-negative-scenarios",
  title: "Negative Testing Sprint Notes",
  meetingDate: "2026-11-20T10:00:00Z",
  timezone: "America/New_York",
  content: `
Sprint Retrospective:
Alex should review the packaging specs soon.
Someone mentioned that inventory sync depends on the legacy mainframe export.
`.trim(),
};

export const negativeRawExtraction: RawExtractionResult = {
  tasks: [
    {
      tempId: "N1",
      title: "Review packaging specs",
      description: "Review box dimensions",
      rawOwner: "Alex", // Ambiguous: Alex Rivera vs Alex Zhang
      rawDueDate: "soon", // Ambiguous date
      rawProject: "Unknown Project XYZ", // Unresolved project
      rawDependencies: [
        {
          taskReference: "Legacy Mainframe Export", // Unknown dependency (not in batch)
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "inventory sync depends on the legacy mainframe export",
        },
      ],
      evidenceQuote: "Alex should review the packaging specs soon.",
      confidence: "MEDIUM",
    },
    {
      tempId: "N2",
      title: "Hallucinated Evidence Task",
      description: "Task with fake quote",
      rawOwner: "Maya",
      rawDueDate: "2026-11-25",
      rawProject: null,
      rawDependencies: [],
      evidenceQuote: "This sentence does not exist anywhere in the meeting notes.",
      confidence: "LOW",
    },
  ],
};
