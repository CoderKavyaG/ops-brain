# Ops Brain: Meeting-to-Task Extraction & Operations Engine

Ops Brain is an autonomous-assisted operations platform designed for startup founders, engineering leads, and technical product managers. It transforms unstructured meeting notes into verified, dependency-aware task proposals in Notion, enforces strict human approval boundaries before task activation, and dispatches rich Block Kit notifications to assignees via Slack.

In addition, Ops Brain provides a read-only Founder Daily Operations Brief that queries live Notion tasks to rank actionable focus, surface blocked work, and highlight deadline risks without LLM token cost or hallucination risk.

---

## Architecture Overview

```mermaid
flowchart TD
    subgraph Ingestion["1. Ingestion"]
        Meeting["Meeting Notes (Markdown / Notion)"]
    end

    subgraph Extraction["2. Extraction & Resolution"]
        LLM["LLM Structured Extraction (Zod)"]
        Resolvers["Resolvers (Owner, Date, Project)"]
    end

    subgraph Inference["3. Graph Engine & Inference"]
        Graph["Dependency DAG & Cycle Detection"]
        InferenceEngine["Artifact Phrase Inference Engine"]
    end

    subgraph NotionSync["4. Notion Human Review"]
        Writer["Notion Task Writer"]
        Proposal["Notion Task Page (Review Status: In Review)"]
        Suggestions["Inferred Dependency Blocks (Suggestions)"]
    end

    subgraph ApprovalGate["5. Human Approval Boundary"]
        Human["Human Reviewer (Notion UI)"]
        Transition["StateTransitionEngine (Auth & Hash Verification)"]
    end

    subgraph Execution["6. Activation & Dispatch"]
        Activation["Execution Status -> In Progress"]
        Dedupe["Intra-Process Deduplication Cache"]
        SlackClient["Slack Web API Client (Native Fetch)"]
        SlackDM["Slack Direct Message (Block Kit)"]
    end

    subgraph Reporting["7. Read-Only Intelligence"]
        TaskReader["Notion Task Reader (Pagination Scan)"]
        PriorityEngine["Operations Priority Engine"]
        Brief["Founder Daily Operations Brief (CLI)"]
    end

    Meeting --> LLM
    LLM --> Resolvers
    Resolvers --> Graph
    Graph --> InferenceEngine
    InferenceEngine --> Writer
    Writer --> Proposal
    Writer --> Suggestions

    Proposal --> Human
    Human -->|Approves & Confirms Relations| Transition
    Transition --> Activation
    Activation --> Dedupe
    Dedupe --> SlackClient
    SlackClient --> SlackDM

    Proposal -.->|Read-Only Scan| TaskReader
    TaskReader --> PriorityEngine
    PriorityEngine --> Brief
```

---

## Implemented Capabilities vs. Planned Capabilities

| Capability | Current Status in Prototype | Production Target |
| :--- | :--- | :--- |
| **Meeting Notes Ingestion** | **Implemented**: Parses local markdown files or Notion page blocks via Notion API. | Inbound webhook receivers for Zoom transcripts, Google Meet, and Notion webhooks. |
| **Task & Action Extraction** | **Implemented**: OpenRouter adapter with strict Zod schema validation and boundary corrections. | Multi-model consensus and confidence-scored re-prompting. |
| **Entity Resolution** | **Implemented**: Deterministic date resolution (timezones, relative dates) and directory matching. | Live Google Calendar / HRIS directory sync. |
| **Dependency Inference** | **Implemented**: Deterministic artifact phrase matching (e.g., "prepare brief" -> "review brief") with cycle detection. | Historical dependency learning from project repository history. |
| **Human Review Boundary** | **Implemented**: Tasks write as `Review Status: In Review` with suggestions serialized into Notion page blocks. | Interactive Notion buttons / custom review dashboard. |
| **Activation Guardrail** | **Implemented**: State transition engine verifies review status and hash integrity before activation. | Enterprise OIDC / SAML identity provider verification. |
| **Slack Notifications** | **Implemented**: Outbound Web API client with rate-limiting backoff, Block Kit formatting, and process deduplication. | Live workspace deployment with two-way Slack interactive action buttons. |
| **Daily Operations Brief** | **Implemented**: Read-only terminal report (`npm run ops:brief`) ranking Today's Focus and Blocked tasks. | Scheduled Slack morning digest and executive email summary. |

---

## Technology Stack

- **Runtime & Language**: Node.js (v20+), TypeScript 5.8 (ESM, `NodeNext` module resolution).
- **Data Validation**: [Zod](https://github.com/colinhacks/zod) for runtime schema validation and structured JSON contracts.
- **Testing Framework**: [Vitest](https://vitest.dev/) (375+ unit and integration tests with zero live credential dependencies).
- **External APIs**:
  - **Notion Web API (v1 / data sources)**: Workspace search, page retrieval, block parsing, and task write-backs.
  - **Slack Web API**: Native `fetch` client calling `conversations.open` and `chat.postMessage`.
  - **OpenRouter API**: LLM inference supporting OpenAI, Anthropic, and open-source models.
- **Execution Binary**: Locally installed `tsx` for reproducible TypeScript execution without global `npx` dependencies.

---

## Setup and Configuration

### Prerequisites
- Node.js `20.10.0` or higher
- npm `10.0.0` or higher

### Installation
```bash
# Clone the repository and install dependencies
cd ops-brain
npm install
```

### Environment Configuration
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

Configure the following variables in `.env`:

```ini
# OpenRouter LLM Configuration
OPENROUTER_API_KEY=your_openrouter_api_key_here
OPENROUTER_MODEL=meta-llama/llama-3.3-70b-instruct

# Notion Integration Configuration
# 1. Create an internal integration at https://www.notion.so/my-integrations
# 2. Share your Tasks and Meetings databases with the integration
NOTION_TOKEN=secret_your_notion_integration_token_here
NOTION_TASKS_DATABASE_ID=your_32_character_tasks_database_id_here
NOTION_MEETING_PAGE_ID=your_meeting_page_id_here

# Slack Integration Configuration
# Bot User OAuth Token (starts with xoxb-)
SLACK_BOT_TOKEN=xoxb-your-slack-bot-token-here
SLACK_NOTIFICATIONS_ENABLED=false
# Explicit Notion UUID to Slack User ID mapping (JSON format)
SLACK_USER_MAPPING={"notion-member-uuid":"U0123456789"}

# Timezone Configuration for Daily Brief
OPS_BRIEF_TIMEZONE=Asia/Kolkata
```

#### Slack Bot Token Scopes
To enable outbound direct messages, create a Slack App at [api.slack.com/apps](https://api.slack.com/apps) with the following minimum required scopes:
- `chat:write`: Post messages to conversations.
- `im:write`: Open direct message conversations with users.

> [!NOTE]
> `users:read` is **not required**. Ops Brain resolves recipient Slack IDs strictly from the explicit mapping defined in `SLACK_USER_MAPPING`.

---

## Running the Project

All commands are defined in `package.json` and execute via local dev dependencies:

| Command | Description |
| :--- | :--- |
| `npm run typecheck` | Executes `tsc --noEmit` to verify full TypeScript type integrity. |
| `npm test` | Runs the full Vitest suite (379+ automated tests) with mocked network calls. |
| `npm run demo` | Runs the deterministic offline end-to-end demo (zero external API keys required). |
| `npm run notion:demo` | Runs the live Notion integration demo (requires `NOTION_TOKEN` and `NOTION_TASKS_DATABASE_ID`). |
| `npm run ops:brief` | Runs the read-only Founder Daily Operations Brief terminal report. |
| `npm run benchmark` | Runs the offline model extraction evaluation on recorded fixtures. |

---

## Demo Walkthroughs

### 1. Offline Deterministic Demo (`npm run demo`)
Executes an end-to-end dry-run using mock meeting notes:
1. Ingests synthetic cross-functional meeting notes.
2. Extracts action items via deterministic mock extraction adapter.
3. Infers prerequisite relationships and checks for dependency cycles.
4. Simulates proposal creation, human approval, and task activation.
5. Dispatches formatted assignment notifications to the deterministic console adapter.

```bash
npm run demo
```

### 2. Live Notion Integration Demo (`npm run notion:demo`)
Connects to your real Notion workspace to ingest a meeting page and write task proposals:
1. Validates Notion integration token and discovers database schemas.
2. Reads blocks from `NOTION_MEETING_PAGE_ID`.
3. Ingests action items and resolves owners against workspace users.
4. Writes proposals to your Notion Tasks database with `Review Status: In Review` and `Execution Status: Not Started`.
5. Serializes inferred dependencies as visible callout blocks on the proposal page for human review.

```bash
npm run notion:demo
```

### 3. Founder Daily Operations Brief (`npm run ops:brief`)
A read-only intelligence tool that founders can run every morning:
- **Today's Focus**: Top 3 actionable tasks (Approved, Not Started / In Progress, zero incomplete dependencies, sorted by urgency).
- **Needs Attention**: Proposals pending review, rejected items, or tasks with missing owners/dates.
- **Blocked / Waiting**: Tasks with confirmed prerequisite relations where the prerequisite is not yet `Done`.
- **At Risk**: Tasks that are overdue or approaching deadlines within 3 calendar days.
- **Completed**: Tasks with `Execution Status: Done`.

```bash
npm run ops:brief
```

---

## Safety and Engineering Decisions

1. **Strict Human-in-the-Loop Approval Boundary**:
   AI extraction creates proposals in `Review Status: In Review`. Tasks are **never** automatically activated or notified to team members until an authorized human changes the review status to `Approved` in Notion.
2. **Explicit Dependency Confirmation**:
   Inferred dependencies are serialized as informational callouts. They do **not** automatically populate Notion relation properties or shift downstream deadlines. A task is only considered blocked if a human reviewer confirms the relation property in Notion.
3. **No Hallucinated Dates or Owners**:
   If an action item lacks a clear assignee or deadline, Ops Brain leaves the assignee as `Unassigned` and due date as `null`, routing the task to `Needs Attention`.
4. **Fail-Closed Recipient Mapping**:
   Notion user UUIDs and Slack user IDs are strictly separated. If an assignee lacks an explicit entry in `SLACK_USER_MAPPING`, dispatch fails closed with `UNMAPPED_SLACK_USER` rather than guessing or broadcasting publicly.
5. **Post-Activation Dispatch**:
   The workflow orchestrator dispatches notifications strictly after `StateTransitionEngine` confirms successful activation to `In Progress`.
6. **Zero Token Leakage**:
   Slack bot tokens and Notion API keys are strictly redacted from logs, error messages, and exception payloads.
7. **Process-Local Deduplication**:
   An intra-process deduplication cache prevents double-posting during repeated orchestrator ticks.

---

## Current Limitations & Production Roadmap

This prototype represents a validated architecture with high test coverage, but has documented limitations before production deployment:

- **Manual CLI Ingestion**: Ingestion currently runs via CLI triggers rather than continuous background webhooks.
- **Process-Local Deduplication**: The deduplication cache is in-memory. If the Node.js process terminates, the cache resets. A durable outbox table or Notion status property is planned for production.
- **At-Least-Once Delivery**: If a Slack HTTP response is dropped after Slack accepts the message, retry backoff may result in duplicate message delivery.
- **Live Slack Workspace Verification**: The Slack Web API client is comprehensively unit-tested against mocked HTTP responses (verifying retries, rate-limits, and Block Kit formatting), but has not yet been deployed to a live multi-user Slack workspace.
- **Test Authenticator**: State transitions use a cryptographic hash check and test authenticator interface; production requires integration with Google Workspace / Okta SSO.
- **CLI Interface**: All outputs are presented in terminal formatting; a dedicated web UI is on the roadmap.

---

## Project Structure

```
ops-brain/
├── docs/                                # Technical architecture and integration guides
│   └── slack-integration.md             # Slack App scopes, error taxonomy, and setup
├── src/
│   ├── cli/                             # CLI entry points
│   │   ├── demo.ts                      # Offline end-to-end demonstration
│   │   ├── notion-demo.ts               # Live Notion ingestion & proposal creation
│   │   └── ops-brief.ts                 # Read-only Founder Daily Operations Brief
│   ├── contracts/                       # Zod schemas and TypeScript data models
│   │   ├── index.ts                     # Public contract definitions
│   │   └── schema.ts                    # TaskProposal and Extraction schemas
│   ├── engine/                          # Core deterministic logic engines
│   │   ├── canonical-hash.ts            # Proposal hashing for tamper detection
│   │   ├── priority-engine.ts           # Founder brief prioritization & bucketing
│   │   └── state-transition-engine.ts   # Approval and activation state machine
│   ├── graph/                           # Dependency management
│   │   ├── graph-engine.ts              # DAG construction and cycle detection
│   │   └── inference-engine.ts          # Artifact phrase dependency inference
│   ├── integrations/                    # External service integrations
│   │   └── notion/                      # Notion API client, ingester, mapper, writer
│   │       ├── client.ts                # Rate-limited Notion HTTP client
│   │       ├── meeting-ingester.ts      # Meeting page block parser
│   │       ├── proposal-serializer.ts   # Inferred dependency block generator
│   │       ├── schema-mapper.ts         # Notion property schema inspector
│   │       ├── task-reader.ts           # Paginated task query engine
│   │       └── task-writer.ts           # Task proposal page creator
│   ├── notifications/                   # Notification adapters and clients
│   │   ├── notification-service.ts      # Console, Mock, and Slack adapters
│   │   ├── slack-client.ts              # Production Slack Web API fetch client
│   │   └── slack-user-mapping.ts        # Notion-to-Slack user ID mapping
│   ├── pipeline/                        # Extraction pipeline & LLM adapters
│   │   ├── mock-adapter.ts              # Offline fixture adapter
│   │   ├── openrouter-adapter.ts        # Live OpenRouter API adapter
│   │   └── pipeline-orchestrator.ts     # Ingestion -> extraction coordinator
│   └── resolvers/                       # Deterministic normalization
│       ├── date.ts                      # Relative and ISO date parser
│       ├── owner.ts                     # Assignee directory resolver
│       └── project.ts                   # Project identifier resolver
└── tests/                               # Comprehensive Vitest test suite
    ├── benchmark/                       # Model extraction benchmarks
    ├── cli/                             # CLI configuration & validation tests
    ├── contracts/                       # Zod schema validation tests
    ├── engine/                          # State machine and priority engine tests
    ├── graph/                           # DAG and inference unit tests
    ├── integrations/notion/             # Notion client, reader, writer tests
    ├── notifications/                   # Slack client, backoff, and adapter tests
    ├── pipeline/                        # Extraction pipeline unit tests
    ├── resolvers/                       # Date, owner, and project resolver tests
    └── workflow/                        # End-to-end orchestrator tests
```
