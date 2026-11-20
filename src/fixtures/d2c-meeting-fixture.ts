import type { MeetingInput, TeamMember, Project } from "../contracts/input.js";
import type { RawExtractionResult } from "../contracts/raw-extraction.js";

/**
 * Team directory for fictional D2C brand "Lumina Skincare".
 */
export const luminaTeamDirectory: TeamMember[] = [
  {
    id: "usr-maya",
    name: "Maya Patel",
    email: "maya@luminaskincare.com",
    role: "Founder & CEO",
    aliases: ["Maya", "Maya Patel", "founder", "CEO"],
  },
  {
    id: "usr-leo",
    name: "Leo Chen",
    email: "leo@luminaskincare.com",
    role: "Head of Operations & Supply Chain",
    aliases: ["Leo", "Leo Chen", "Ops Lead"],
  },
  {
    id: "usr-sarah",
    name: "Sarah Jenkins",
    email: "sarah@luminaskincare.com",
    role: "Growth & Lifecycle Marketing Lead",
    aliases: ["Sarah", "Sarah Jenkins", "Growth Lead", "Marketing"],
  },
  {
    id: "usr-alex",
    name: "Alex Rivera",
    email: "alex@luminaskincare.com",
    role: "Brand Marketing Coordinator",
    aliases: ["Alex", "Alex Rivera", "Marketing"],
  },
  {
    id: "usr-david",
    name: "David Kim",
    email: "david@luminaskincare.com",
    role: "Fulfillment & Warehouse Manager",
    aliases: ["David", "David Kim", "Warehouse Lead"],
  },
];

/**
 * Project directory for Lumina Skincare.
 */
export const luminaProjectDirectory: Project[] = [
  {
    id: "proj-holiday-launch",
    name: "Q4 Holiday Bundle Launch",
    code: "HOLIDAY",
    aliases: ["Holiday Launch", "Holiday Bundle", "Q4 Bundle", "Bundle Launch"],
  },
  {
    id: "proj-packaging",
    name: "Packaging & Creative Refresh",
    code: "PACKAGING",
    aliases: ["Packaging Refresh", "Box Redesign", "Creative Refresh", "packaging"],
  },
  {
    id: "proj-ecommerce",
    name: "Shopify Storefront Upgrade",
    code: "STOREFRONT",
    aliases: ["Storefront", "Website Redesign", "Ecommerce"],
  },
];

/**
 * Raw realistic transcript for the D2C meeting.
 */
export const luminaMeetingTranscript = `
Maya Patel (Founder & CEO):
"Welcome everyone. Today we need to lock down our Q4 Holiday Bundle Launch operations and creative deliverables.
We've got strict factory cutoff dates and our marketing calendar needs to be aligned.

First, on fulfillment: Leo, where are we on the 3PL contract for holiday kitting?"

Leo Chen (Head of Operations):
"I've negotiated the terms down with ShipBob. Leo will finalize the warehouse 3PL packaging contract by November 28, 2026 so we can begin receiving the raw components."

Maya Patel:
"Great. Next, on creative: we need the hero bundle photography finished before Sarah can push any teaser campaigns.
Maya will review and approve the final packaging photography by November 24, 2026."

Sarah Jenkins (Growth & Marketing):
"Perfect. Sarah will launch the email teaser campaign once the packaging photography is approved by Maya.
We already have the audience segments ready in Klaviyo."

Maya Patel:
"Also, what about the gift box outer carton? Marketing should coordinate the packaging box redesign with the external design agency."

Sarah Jenkins:
"Understood, someone from the marketing crew will sync with the agency on the carton specs."

Leo Chen:
"One heads up on supply chain: if the custom glass bottles clear customs before Friday, we'll order an additional 2,000 units of gift ribbon from the local supplier. But that is contingent on customs clearing on time."

Maya Patel:
"Makes sense. Let's not commit any ribbon spend until the bottles are physically in the port warehouse.
And before we wrap up, does everyone agree on Thai food for next month's holiday team offsite dinner, or do we want Italian?"

David Kim:
"Thai food is definitely the unanimous team favorite."

Maya Patel:
"Thai food it is! Thanks team, let's execute."
`.trim();

/**
 * Realistic MeetingInput contract representing the Lumina Skincare sync.
 */
export const sampleLuminaMeetingInput: MeetingInput = {
  id: "meet-lumina-q4-launch",
  title: "Q4 Holiday Bundle Launch & Logistics Sync",
  content: luminaMeetingTranscript,
  meetingDate: "2026-11-20T10:00:00.000Z",
  timezone: "America/Los_Angeles",
  attendees: ["Maya Patel", "Leo Chen", "Sarah Jenkins", "David Kim"],
};

/**
 * Deterministic raw extraction output fixture for offline simulation and unit testing.
 * Strictly adheres to the RawExtractionResult schema and extraction rules:
 *  - Captures 3 committed tasks
 *  - Captures 1 explicit dependency edge (Sarah depends on Maya)
 *  - Captures 1 ambiguous owner mention ("Marketing")
 *  - Captures 1 conditional commitment ("if custom glass bottles clear customs")
 *  - Excludes unrelated discussion (team offsite dinner)
 */
export const sampleLuminaExtractionResult: RawExtractionResult = {
  tasks: [
    {
      tempId: "T1",
      title: "Finalize warehouse 3PL packaging contract",
      description: "Finalize negotiated terms with ShipBob for holiday kitting components receipt.",
      rawOwner: "Leo",
      rawDueDate: "November 28, 2026",
      rawProject: "Q4 Holiday Bundle Launch",
      rawDependencies: [],
      evidenceQuote: "Leo will finalize the warehouse 3PL packaging contract by November 28, 2026 so we can begin receiving the raw components.",
      confidence: "HIGH",
      isConditional: false,
    },
    {
      tempId: "T2",
      title: "Review and approve final packaging photography",
      description: "Review and give final approval on the hero bundle photography for the holiday bundle.",
      rawOwner: "Maya",
      rawDueDate: "November 24, 2026",
      rawProject: "Packaging Refresh",
      rawDependencies: [],
      evidenceQuote: "Maya will review and approve the final packaging photography by November 24, 2026.",
      confidence: "HIGH",
      isConditional: false,
    },
    {
      tempId: "T3",
      title: "Launch email teaser campaign",
      description: "Push holiday bundle email teaser campaign to pre-segmented Klaviyo audiences.",
      rawOwner: "Sarah",
      rawDueDate: null,
      rawProject: "Q4 Holiday Bundle Launch",
      rawDependencies: [
        {
          taskReference: "Review and approve final packaging photography",
          relationshipType: "DEPENDS_ON",
          evidenceQuote: "Sarah will launch the email teaser campaign once the packaging photography is approved by Maya.",
        },
      ],
      evidenceQuote: "Sarah will launch the email teaser campaign once the packaging photography is approved by Maya.",
      confidence: "HIGH",
      isConditional: false,
    },
    {
      tempId: "T4",
      title: "Coordinate packaging box redesign with external design agency",
      description: "Sync with external design agency on gift box outer carton redesign specifications.",
      rawOwner: "Marketing",
      rawDueDate: null,
      rawProject: "Packaging Refresh",
      rawDependencies: [],
      evidenceQuote: "Marketing should coordinate the packaging box redesign with the external design agency.",
      confidence: "MEDIUM",
      isConditional: false,
    },
    {
      tempId: "T5",
      title: "Order additional 2,000 units of gift ribbon",
      description: "Purchase additional ribbon from local supplier contingent on bottle customs clearance.",
      rawOwner: "Leo",
      rawDueDate: null,
      rawProject: "Q4 Holiday Bundle Launch",
      rawDependencies: [],
      evidenceQuote: "if the custom glass bottles clear customs before Friday, we'll order an additional 2,000 units of gift ribbon from the local supplier.",
      confidence: "LOW",
      isConditional: true,
    },
  ],
};
