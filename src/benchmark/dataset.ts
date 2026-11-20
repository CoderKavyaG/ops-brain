import type { GoldBenchmarkDataset } from "./types.js";

const commonTeam = [
  {
    id: "usr-priya",
    name: "Priya Sharma",
    email: "priya.sharma@example.com",
    role: "Content Lead",
    aliases: ["Priya", "PS"],
  },
  {
    id: "usr-aman",
    name: "Aman Gupta",
    email: "aman.gupta@example.com",
    role: "Backend Engineer",
    aliases: ["Aman", "AG"],
  },
  {
    id: "usr-nirav",
    name: "Nirav Patel",
    email: "nirav.patel@example.com",
    role: "Packaging Designer",
    aliases: ["Nirav", "Nirav bhai"],
  },
  {
    id: "usr-vikram",
    name: "Vikram Malhotra",
    email: "vikram.m@example.com",
    role: "DevOps Engineer",
    aliases: ["Vikram", "VM"],
  },
  {
    id: "usr-alex-k",
    name: "Alex Kumar",
    email: "alex.k@example.com",
    role: "UI Designer",
    aliases: ["Alex"],
  },
  {
    id: "usr-alex-m",
    name: "Alex Miller",
    email: "alex.m@example.com",
    role: "Product Manager",
    aliases: ["Alex"],
  },
];

const commonProjects = [
  {
    id: "proj-d2c-growth",
    name: "D2C Brand Growth",
    code: "GROWTH",
    aliases: ["growth sprint", "brand expansion"],
  },
  {
    id: "proj-portal",
    name: "Customer Web Portal",
    code: "PORTAL",
    aliases: ["web portal", "portal v2"],
  },
];

export const goldBenchmarkDataset: GoldBenchmarkDataset = {
  version: "1.0.0",
  description:
    "Ground truth benchmark dataset for evaluating meeting-to-task extraction engines.",
  examples: [
    // 1. Clear English task commitment
    {
      id: "EX-01",
      description: "Standard English explicit commitment with calendar date",
      tags: ["english", "explicit-commitment", "exact-owner"],
      meeting: {
        id: "m-01",
        title: "Sprint Planning - English",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Priya stated: "Priya will write and publish the customer newsletter by Nov 25, 2026 for the brand expansion project."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Write and publish customer newsletter",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-priya",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-25",
          expectedProjectStatus: "RESOLVED",
          expectedResolvedProjectId: "proj-d2c-growth",
          expectedEvidenceQuote:
            "Priya will write and publish the customer newsletter by Nov 25, 2026 for the brand expansion project.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 2. Relative date "tomorrow"
    {
      id: "EX-02",
      description: "English relative date 'tomorrow'",
      tags: ["english", "relative-date"],
      meeting: {
        id: "m-02",
        title: "Daily Standup",
        meetingDate: "2026-11-20T14:00:00Z",
        timezone: "America/New_York",
        content:
          'Aman committed: "Aman will fix the API authentication bug tomorrow."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Fix API authentication bug",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-21",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Aman will fix the API authentication bug tomorrow.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 3. Hinglish code-switching with explicit date
    {
      id: "EX-03",
      description: "Hinglish natural code-switching with date commitment",
      tags: ["hinglish", "code-switching"],
      meeting: {
        id: "m-03",
        title: "Growth Sync Hinglish",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "Asia/Kolkata",
        content:
          'Priya ne confirm kiya: "Priya will finalize the marketing ad copy by 2026-11-24, baki sab ready hai."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Finalize marketing ad copy",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-priya",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-24",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Priya will finalize the marketing ad copy by 2026-11-24, baki sab ready hai.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 4. Hinglish payment infra
    {
      id: "EX-04",
      description: "Hinglish backend integration commitment",
      tags: ["hinglish", "payment-infra"],
      meeting: {
        id: "m-04",
        title: "Payment Gateway Sync",
        meetingDate: "2026-11-20T12:00:00Z",
        timezone: "Asia/Kolkata",
        content:
          'Aman bole: "Aman payment gateway integration complete kar dega by 2026-11-28 for web portal."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Complete payment gateway integration",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-28",
          expectedProjectStatus: "RESOLVED",
          expectedResolvedProjectId: "proj-portal",
          expectedEvidenceQuote:
            "Aman payment gateway integration complete kar dega by 2026-11-28 for web portal.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 5. Gujarati business task
    {
      id: "EX-05",
      description: "Natural Gujarati design task with relative date",
      tags: ["gujarati", "natural-code-switching"],
      meeting: {
        id: "m-05",
        title: "Packaging Review",
        meetingDate: "2026-11-20T11:00:00Z",
        timezone: "Asia/Kolkata",
        content:
          'Nirav bhai bolya: "Nirav will complete packaging box design tomorrow."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Complete packaging box design",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-nirav",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-21",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Nirav will complete packaging box design tomorrow.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 6. Gujarati milestone
    {
      id: "EX-06",
      description: "Gujarati website launch milestone commitment",
      tags: ["gujarati", "milestone"],
      meeting: {
        id: "m-06",
        title: "Launch Timeline Sync",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "Asia/Kolkata",
        content:
          'Consensus: "Team will execute the portal launch milestone on 2026-12-10."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Portal launch milestone",
          expectedOwnerStatus: "UNASSIGNED",
          expectedResolvedMemberId: null,
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-12-10",
          expectedProjectStatus: "UNRESOLVED",
          expectedResolvedProjectId: null,
          expectedAmbiguityFlags: ["UNRESOLVED_PROJECT"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Team will execute the portal launch milestone on 2026-12-10.",
          isMilestone: true,
        },
      ],
    },

    // 7. Explicitly unassigned milestone
    {
      id: "EX-07",
      description: "Explicitly unassigned milestone event",
      tags: ["unassigned-milestone", "consensus"],
      meeting: {
        id: "m-07",
        title: "Q4 Roadmap",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Decision: "The team agreed the brand expansion milestone will be reached by 2026-12-15."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Brand expansion milestone",
          expectedOwnerStatus: "UNASSIGNED",
          expectedResolvedMemberId: null,
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-12-15",
          expectedProjectStatus: "RESOLVED",
          expectedResolvedProjectId: "proj-d2c-growth",
          expectedEvidenceQuote:
            "The team agreed the brand expansion milestone will be reached by 2026-12-15.",
          isMilestone: true,
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 8. Ambiguous owner name collision
    {
      id: "EX-08",
      description: "Owner mention matches multiple team members",
      tags: ["ambiguous-owner", "name-collision"],
      meeting: {
        id: "m-08",
        title: "Design Critique",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Notes: "Alex will review the checkout wireframes by 2026-11-25."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Review checkout wireframes",
          expectedOwnerStatus: "AMBIGUOUS",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-25",
          expectedProjectStatus: "UNASSIGNED",
          expectedAmbiguityFlags: ["AMBIGUOUS_OWNER"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Alex will review the checkout wireframes by 2026-11-25.",
        },
      ],
    },

    // 9. Unknown owner
    {
      id: "EX-09",
      description: "Owner mentioned is not in the team directory",
      tags: ["unresolved-owner"],
      meeting: {
        id: "m-09",
        title: "Security Sync",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Notes: "CyberConsultant LLC will perform the vulnerability scan by 2026-12-01."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Perform vulnerability scan",
          expectedOwnerStatus: "UNRESOLVED",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-12-01",
          expectedProjectStatus: "UNASSIGNED",
          expectedAmbiguityFlags: ["UNRESOLVED_OWNER"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "CyberConsultant LLC will perform the vulnerability scan by 2026-12-01.",
        },
      ],
    },

    // 10. Vague date "soon"
    {
      id: "EX-10",
      description: "Task with vague date expression 'soon'",
      tags: ["vague-date", "ambiguous-date"],
      meeting: {
        id: "m-10",
        title: "Database Maintenance",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Aman mentioned: "Aman will optimize the database indexes soon."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Optimize database indexes",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "AMBIGUOUS",
          expectedProjectStatus: "UNASSIGNED",
          expectedAmbiguityFlags: ["AMBIGUOUS_DUE_DATE"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Aman will optimize the database indexes soon.",
        },
      ],
    },

    // 11. Vague date "sometime next week"
    {
      id: "EX-11",
      description: "Task with vague date 'sometime next week'",
      tags: ["vague-date"],
      meeting: {
        id: "m-11",
        title: "Frontend Cleanup",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Vikram stated: "Vikram will upgrade docker containers sometime next week."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Upgrade docker containers",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-vikram",
          expectedDateStatus: "AMBIGUOUS",
          expectedProjectStatus: "UNASSIGNED",
          expectedAmbiguityFlags: ["AMBIGUOUS_DUE_DATE"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Vikram will upgrade docker containers sometime next week.",
        },
      ],
    },

    // 12. Brainstorming idea without task commitment (Expected: 0 tasks)
    {
      id: "EX-12",
      description: "Casual ideation without commitment to work",
      tags: ["idea-discussion", "no-task"],
      meeting: {
        id: "m-12",
        title: "AI Brainstorming",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          "The team discussed AI workflows. Priya thought it might be neat to have an automated newsletter agent in the future, but no plans were made.",
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [], // Zero actionable tasks
    },

    // 13. Negated commitment (Expected: 0 tasks)
    {
      id: "EX-13",
      description: "Explicit rejection/negation of a proposed task",
      tags: ["negated-commitment", "no-task"],
      meeting: {
        id: "m-13",
        title: "Quarterly Review",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Consensus: "We explicitly decided NOT to launch the mobile app this quarter. Cancel all mobile app tasks."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [], // Zero tasks should be committed
    },

    // 14. Second negated task (Expected: 0 tasks)
    {
      id: "EX-14",
      description: "Proposal raised by attendee but rejected by team",
      tags: ["negated-commitment", "no-task"],
      meeting: {
        id: "m-14",
        title: "Branding Retrospective",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          "Priya suggested redesigning the brand logo for the campaign, but the leadership team explicitly refused and voted against it.",
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [],
    },

    // 15. Conditional idea (Contingent commitment)
    {
      id: "EX-15",
      description: "Conditional statement dependent on unconfirmed external event",
      tags: ["conditional", "contingent"],
      meeting: {
        id: "m-15",
        title: "Contract Negotiations",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Notes: "If the client signs the contract, Vikram will set up the staging sandbox environment."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Set up staging sandbox environment",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-vikram",
          expectedDateStatus: "UNSET",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "If the client signs the contract, Vikram will set up the staging sandbox environment.",
          isConditional: true,
          expectedReviewStatus: "NEEDS_CLARIFICATION",
        },
      ],
    },

    // 16. Linear dependency chain
    {
      id: "EX-16",
      description: "Two tasks with explicit prerequisite relationship",
      tags: ["dependency-chain", "prerequisite"],
      meeting: {
        id: "m-16",
        title: "Deployment Sync",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content: `
Aman said: "Aman will run the database migrations by 2026-11-25."
Vikram added: "Vikram will deploy the backend API by 2026-11-26, which depends on database migrations."
        `.trim(),
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Run database migrations",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-25",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Aman will run the database migrations by 2026-11-25.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
        {
          expectedTitle: "Deploy backend API",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-vikram",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-26",
          expectedProjectStatus: "UNASSIGNED",
          expectedDependencies: [
            {
              targetTitleOrReference: "Run database migrations",
              relationshipType: "DEPENDS_ON",
            },
          ],
          expectedEvidenceQuote:
            "Vikram will deploy the backend API by 2026-11-26, which depends on database migrations.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 17. Unknown dependency reference
    {
      id: "EX-17",
      description: "Task depending on an unextracted external task",
      tags: ["unknown-dependency"],
      meeting: {
        id: "m-17",
        title: "Integration Check",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content:
          'Vikram said: "Vikram will deploy web portal by 2026-11-30 once the legacy SAP export is ready."',
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Deploy web portal",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-vikram",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-30",
          expectedProjectStatus: "RESOLVED",
          expectedResolvedProjectId: "proj-portal",
          expectedDependencies: [
            {
              targetTitleOrReference: "legacy SAP export",
              relationshipType: "DEPENDS_ON",
            },
          ],
          expectedAmbiguityFlags: ["UNRESOLVED_DEPENDENCY"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Vikram will deploy web portal by 2026-11-30 once the legacy SAP export is ready.",
        },
      ],
    },

    // 18. Repeated discussion of the same task in meeting
    {
      id: "EX-18",
      description: "Single task discussed twice in the transcript",
      tags: ["repeated-discussion", "deduplication"],
      meeting: {
        id: "m-18",
        title: "Extended Review",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content: `
Early in meeting: "Priya will draft the press release by 2026-11-25."
Later in meeting: "To reconfirm, Priya will draft the press release by 2026-11-25."
        `.trim(),
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Draft press release",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-priya",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-25",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Priya will draft the press release by 2026-11-25.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 19. Disconnected independent tasks
    {
      id: "EX-19",
      description: "Two distinct independent tasks with no dependencies",
      tags: ["independent-tasks"],
      meeting: {
        id: "m-19",
        title: "Department Sync",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content: `
Priya will write marketing email by 2026-11-25.
Aman will upgrade server memory by 2026-11-26.
        `.trim(),
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Write marketing email",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-priya",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-25",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote: "Priya will write marketing email by 2026-11-25.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
        {
          expectedTitle: "Upgrade server memory",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "RESOLVED",
          expectedResolvedDate: "2026-11-26",
          expectedProjectStatus: "UNASSIGNED",
          expectedEvidenceQuote:
            "Aman will upgrade server memory by 2026-11-26.",
          expectedReviewStatus: "READY_FOR_APPROVAL",
        },
      ],
    },

    // 20. Cyclic dependency discussion
    {
      id: "EX-20",
      description: "Two tasks mutually blocking each other in discussion",
      tags: ["dependency-cycle"],
      meeting: {
        id: "m-20",
        title: "Architecture Deadlock",
        meetingDate: "2026-11-20T10:00:00Z",
        timezone: "America/New_York",
        content: `
Aman said: "Aman will build the API schema once Vikram finishes the database tables."
Vikram replied: "Vikram will build the database tables once Aman finishes the API schema."
        `.trim(),
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [
        {
          expectedTitle: "Build API schema",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-aman",
          expectedDateStatus: "UNSET",
          expectedProjectStatus: "UNASSIGNED",
          expectedDependencies: [
            {
              targetTitleOrReference: "Build database tables",
              relationshipType: "DEPENDS_ON",
            },
          ],
          expectedAmbiguityFlags: ["DEPENDENCY_CYCLE"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Aman will build the API schema once Vikram finishes the database tables.",
        },
        {
          expectedTitle: "Build database tables",
          expectedOwnerStatus: "RESOLVED",
          expectedResolvedMemberId: "usr-vikram",
          expectedDateStatus: "UNSET",
          expectedProjectStatus: "UNASSIGNED",
          expectedDependencies: [
            {
              targetTitleOrReference: "Build API schema",
              relationshipType: "DEPENDS_ON",
            },
          ],
          expectedAmbiguityFlags: ["DEPENDENCY_CYCLE"],
          expectedReviewStatus: "NEEDS_CLARIFICATION",
          expectedEvidenceQuote:
            "Vikram will build the database tables once Aman finishes the API schema.",
        },
      ],
    },

    // 21. Casual banter with no actionable tasks (Expected: 0 tasks)
    {
      id: "EX-21",
      description: "Social conversation with no commitments",
      tags: ["chitchat", "no-task"],
      meeting: {
        id: "m-21",
        title: "Friday Coffee Chat",
        meetingDate: "2026-11-20T16:00:00Z",
        timezone: "America/New_York",
        content:
          "Team gathered for virtual coffee. Discussed weekend plans, cricket matches, and vacation travel. Have a great weekend everyone!",
      },
      teamDirectory: commonTeam,
      projectDirectory: commonProjects,
      expectedTasks: [],
    },
  ],
};
