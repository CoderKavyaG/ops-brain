# PRD: Ops Brain V1 — Meeting Ingestion & Operations Engine

## 1. Product Objective
- **Problem**: Startup founders, engineering leads, and technical operators waste 5–10 hours each week manually reviewing meeting notes, tracking down action item owners, and discovering hidden dependency blockers after deadlines have passed. Generic AI tools either hallucinate ungrounded commitments or silently mutate project boards without human verification.
- **Primary User Workflow**:
  1. Meeting notes are recorded in a Notion page (in a designated Meetings database).
  2. Ops Brain ingests the page blocks, extracts action items using a validated LLM schema, resolves owners/dates/projects, and infers prerequisite dependencies from artifact phrases.
  3. Tasks are written to the Notion Tasks database as `Review Status: In Review` and `Execution Status: Not Started`. Inferred dependencies are serialized into visible page callout blocks for human inspection.
  4. Founder/Lead reviews the proposals in Notion, confirms or rejects dependencies, and updates the review status to `Approved`.
  5. StateTransitionEngine verifies review status and canonical hash before activating the task to `Execution Status: In Progress`.
  6. Upon successful activation, Ops Brain dispatches a formatted Block Kit direct message to the assignee via the Slack Web API.
  7. Every morning, the founder runs the Founder Daily Operations Brief (`npm run ops:brief`) to inspect Today's Focus (top actionable tasks), Blocked tasks, and upcoming deadline risks without LLM token consumption.
- **Measurable Success Metrics**:
  - ≥ 90% accuracy in assignee and deadline resolution from clean meeting notes.
  - 100% adherence to human approval boundary: zero tasks activated or notified without explicit human approval.
  - Sub-30-second turnaround from meeting ingestion to Notion proposal creation.
  - Sub-5-second execution for the read-only Daily Operations Brief.

---

## 2. V1 Scope: Implementation Reality & Boundaries

### A. Already Implemented and Tested (in Repository)
- **Notion Meeting Ingestion**: Reads Notion block hierarchies (`paragraph`, `heading_1/2/3`, `bulleted_list_item`, `to_do`, `toggle`, `quote`) into normalized markdown text ([src/integrations/notion/meeting-ingester.ts](file:///D:/projects/sorted/ops-brain/src/integrations/notion/meeting-ingester.ts)).
- **Reliable Task Extraction**: OpenRouter adapter enforcing strict Zod schema validation ([src/contracts/schema.ts](file:///D:/projects/sorted/ops-brain/src/contracts/schema.ts)) with verbatim provenance quotes and ambiguity classification.
- **Deterministic Entity Resolvers**:
  - *Date Resolver*: Relative dates, week offsets, ISO timestamps, and `Asia/Kolkata` midnight boundary alignment ([src/resolvers/date.ts](file:///D:/projects/sorted/ops-brain/src/resolvers/date.ts)).
  - *Owner Resolver*: Matches candidate names against Notion workspace users, failing closed to `Unassigned` when ambiguous ([src/resolvers/owner.ts](file:///D:/projects/sorted/ops-brain/src/resolvers/owner.ts)).
  - *Project Resolver*: Normalizes project names and matches Notion relation IDs ([src/resolvers/project.ts](file:///D:/projects/sorted/ops-brain/src/resolvers/project.ts)).
- **Dependency Graph Engine**: DAG cycle detection via Kahn's algorithm ([src/graph/graph-engine.ts](file:///D:/projects/sorted/ops-brain/src/graph/graph-engine.ts)) and date-agnostic artifact phrase dependency inference ([src/graph/inference-engine.ts](file:///D:/projects/sorted/ops-brain/src/graph/inference-engine.ts)).
- **Notion Proposal Write-Back**: Creates task pages in Notion Tasks database with `Review Status: In Review` and serializes inferred dependency suggestions into callout blocks ([src/integrations/notion/task-writer.ts](file:///D:/projects/sorted/ops-brain/src/integrations/notion/task-writer.ts), [proposal-serializer.ts](file:///D:/projects/sorted/ops-brain/src/integrations/notion/proposal-serializer.ts)).
- **Human Approval & Activation Boundary**: Cryptographic SHA-256 canonical hash verification and fail-closed state transition engine enforcing `Review Status: Approved` prior to `Execution Status: In Progress` ([src/engine/state-transition-engine.ts](file:///D:/projects/sorted/ops-brain/src/engine/state-transition-engine.ts)).
- **Outbound Slack Web API Client**: Native `fetch` client implementing `conversations.open` and `chat.postMessage` with Block Kit layouts, HTTP 429 `Retry-After` backoff, transient 5xx retries, fail-fast auth errors, zero token leakage, and intra-process deduplication ([src/notifications/slack-client.ts](file:///D:/projects/sorted/ops-brain/src/notifications/slack-client.ts), [notification-service.ts](file:///D:/projects/sorted/ops-brain/src/notifications/notification-service.ts)).
- **Founder Daily Operations Brief**: CLI tool with full pagination scan (`task-reader.ts`) and deterministic priority ranking (`priority-engine.ts`) ordering Today's Focus, Needs Attention, Blocked, At Risk, and Completed work ([src/cli/ops-brief.ts](file:///D:/projects/sorted/ops-brain/src/cli/ops-brief.ts)).
- **Automated Test Coverage**: 25 Vitest test suites (384 passed tests, 0 failures) mocking external APIs with zero network leaks.

### B. Implemented but Only Simulated or Mocked
- **Slack Live Delivery**: Slack adapter and client are fully implemented and unit-tested against mocked fetch, but have not yet been dispatched to a live multi-user Slack workspace.
- **Multi-Turn Orchestrator**: The end-to-end workflow runner (`demo.ts`, `orchestrator.ts`) uses an in-memory test authenticator (`TestWorkflowAuthenticator`) and mock notification adapter for dry runs.

### C. Required for a Usable V1
- Live workspace validation of Slack Web API delivery against real Slack DM channels using configured `SLACK_USER_MAPPING`.
- A simple local runner/scheduler (cron or polling interval) to run ingestion and output the daily brief automatically.
- Persistent file-backed or SQLite deduplication cache for `sentTaskIds` so notification idempotency survives process restarts.
- Structured file logging for operational errors and rate-limit diagnostics.

### D. Deferred Beyond V1
- Inbound Notion or Slack webhook receiver servers (avoids managing public internet ingress or ngrok tunnels).
- Interactive Slack action buttons (approvals remain exclusively in the Notion UI).
- Enterprise IdP authentication (Okta, SAML, Google OAuth).
- Multi-tenant workspace partitioning or custom web dashboard.
- Automated deadline recalculation or dynamic calendar rescheduling.

---

## 3. Architecture
```mermaid
flowchart TD
    subgraph Ingestion["1. Ingestion"]
        NotionMeeting["Notion Meeting Page"] --> Ingester["NotionMeetingIngester\n(src/integrations/notion/meeting-ingester.ts)"]
    end

    subgraph Extraction["2. Extraction & Resolution"]
        Ingester --> LLM["OpenRouter LLM Adapter\n(Zod Schema: contracts/schema.ts)"]
        LLM --> Resolvers["Entity Resolvers\n(resolvers/date.ts, owner.ts, project.ts)"]
    end

    subgraph GraphInference["3. Graph & Inference"]
        Resolvers --> Graph["GraphEngine (DAG Cycle Detection)"]
        Graph --> Inference["InferenceEngine (Artifact Phrases)"]
    end

    subgraph NotionWrite["4. Notion Human Review"]
        Inference --> Writer["NotionTaskWriter\n(src/integrations/notion/task-writer.ts)"]
        Writer --> NotionTasks[("Notion Tasks Database\nReview Status: In Review\nExecution Status: Not Started")]
    end

    subgraph ApprovalBoundary["5. Approval & Activation"]
        Human["Human Reviewer (Notion UI)"] -->|Sets Review Status: Approved| NotionTasks
        NotionTasks --> TransitionEngine["StateTransitionEngine\n(Hash Verification & Auth Guard)"]
        TransitionEngine --> Activation["Execution Status -> In Progress"]
    end

    subgraph Notifications["6. Slack Delivery"]
        Activation --> SlackAdapter["SlackNotificationAdapter\n(Deduplication & Mapping)"]
        SlackAdapter --> SlackClient["SlackApiClient (Native Fetch)\nconversations.open -> chat.postMessage"]
        SlackClient --> SlackDM["Assignee Slack DM (Block Kit)"]
    end

    subgraph DailyBrief["7. Daily Operations Intelligence"]
        NotionTasks -.->|Read-Only Pagination Scan| TaskReader["NotionTasksReader\n(src/integrations/notion/task-reader.ts)"]
        TaskReader --> PriorityEngine["OperationsPriorityEngine\n(Deterministic Bucketing)"]
        PriorityEngine --> BriefCLI["Founder Daily Brief CLI\n(npm run ops:brief)"]
    end
```

- **Integrations**:
  - *Notion Web API (v1 / data sources)*: Reads meeting notes, writes task proposals with serialized callouts, queries paginated task states.
  - *OpenRouter API*: LLM structured extraction (Llama 3.3 70B / Claude 3.5 Sonnet).
  - *Slack Web API*: Direct messaging via `conversations.open` and `chat.postMessage`.
- **Human Approval Point**: Notion `Review Status` property. Tasks remain inert in `Notion Tasks DB` until a human explicitly marks them `Approved`.

---

## 4. Data Model & Data Ownership

- **Data Ownership Boundaries**:
  - **Notion**: Human-facing operational source of truth for meeting notes, approved tasks, project relations, confirmed dependencies, and review decisions.
  - **Process / Local State (V1)**: System of record for intra-process deduplication (`sentTaskIds`), canonical proposal hashes (`canonical_hash`), and CLI configuration.
- **Meeting Entity** (Notion Meetings DB):
  - `id` (page UUID), `title` (title property), `Meeting Date` (date), `Source` (select), `content` (page blocks).
- **Task Proposal Entity** (Notion Tasks DB):
  - `Task Name` (title), `Review Status` (`In Review` | `Approved` | `Rejected` | `Needs Clarification`).
  - `Execution Status` (`Not Started` | `In Progress` | `Done` | `Blocked`).
  - `Assignee` (Notion people relation), `Project` (Notion project relation), `Due Date` (date).
  - `Proposal ID` (rich text, e.g. `meet-id:PROP-1`), `Proposal Hash` (SHA-256 rich text), `Evidence` (rich text).
  - `Dependencies` (Notion self-relation for confirmed prerequisites).
  - Page Content: Callout block containing serialized inferred dependency suggestions.
- **Slack User Mapping** (`SLACK_USER_MAPPING` env/config):
  - Strict key-value dictionary: `notion_user_uuid` -> `slack_user_id` (e.g. `U0123456789`).

---

## 5. Buy vs. Build Decisions

- **Buy / Managed Services**:
  - *Notion*: Primary database and human review UI. Eliminates building a custom web portal, user management, and permission system.
  - *Slack Web API*: Team communication pipe for direct notifications.
  - *OpenRouter*: Cloud inference gateway for structured LLM extraction without self-hosting GPU infrastructure.
- **Custom Build (Core IP)**:
  - *Inference Engine*: Action verb and artifact phrase dependency inference algorithm.
  - *State Transition Engine*: Cryptographic tamper hashing and fail-closed state transition machine.
  - *Priority Engine*: Explainable, deterministic daily ranking algorithm (Today's Focus, Needs Attention, Blocked, At Risk).
  - *Slack Web API Client*: Lightweight, zero-dependency client using native Node.js `fetch` with exponential backoff and token redaction.
- **Trade-offs**: Relying on Notion's API bounds throughput to Notion's average rate limit (~3 req/sec per token). V1 accommodates this using sequential batch writes and query pagination.

---

## 6. Failure Handling & Resilience

1. **Unresolved Assignee / Ambiguous Mentions**:
   - *Detection*: Name mention cannot be resolved unambiguously to a single Notion workspace user.
   - *Behavior*: Assignee is set to `null` (`Unassigned`), Review Status defaults to `Needs Clarification`.
   - *Safety*: Notification dispatch is strictly suppressed; task surfaces in the Daily Brief under `Needs Attention`.
2. **Notion API Rate Limits (HTTP 429)**:
   - *Detection*: Notion returns HTTP 429 with `Retry-After` header.
   - *Behavior*: `NotionApiClient` parses `Retry-After`, applies bounded backoff up to 3 retries. Fails cleanly with non-secret diagnostic message if retries are exhausted.
3. **Slack API Rate Limits & Transient Errors**:
   - *Detection*: Slack returns HTTP 429 or HTTP 5xx.
   - *Behavior*: `SlackApiClient` backs off exponentially (max 2 retries). Permanent errors (`invalid_auth`, `missing_scope`, `user_not_found`) fail immediately without retry.
4. **Dropped Network During Slack Notification Dispatch**:
   - *Risk*: Slack receives `chat.postMessage` but response drops, causing a retry that could post a duplicate message.
   - *V1 Mitigation*: Intra-process deduplication cache (`sentTaskIds`) suppresses duplicate dispatches within the same execution run. Notification result clearly documents: *"This confirms Slack API receipt, not human read confirmation."*
5. **Circular Dependencies Extracted by LLM**:
   - *Detection*: `GraphEngine` runs Kahn's algorithm; if cycle detected, topological sort returns `hasCycle: true`.
   - *Behavior*: Inferred dependency is stripped, marked with diagnostic warning, and left for human resolution.

---

## 7. Delivery Estimate: Finalizing V1

- **Current Repository Status**: Core logic, CLI commands, Notion integration, graph inference, priority engine, Slack adapter, and tests are **already built and passing** (Milestones 1–11).
- **Remaining Effort to Usable V1**: **3–5 Person-Days**.
  - *Task 1 (1 Day)*: Live Slack workspace deployment testing with actual bot token and verified team member mapping.
  - *Task 2 (1–2 Days)*: File-backed / SQLite persistent cache for `sentTaskIds` to preserve deduplication across process restarts.
  - *Task 3 (1 Day)*: Simple scheduled polling runner / daemon script for automated periodic ingestion.
  - *Task 4 (1 Day)*: End-to-end user acceptance testing on real team meeting notes.
- **Dependencies**: Notion Integration Token shared with target databases, Slack Bot Token (`chat:write`, `im:write`), OpenRouter API key.

---

## 8. Monthly Running Cost (INR Estimates)

*Assumptions: Small team (5–10 people), 40–50 meetings/month (~200–250 tasks extracted/month), daily ops brief runs. Planning ranges based on current API pricing tiers.*

| Component | Responsibility / Nature | Monthly Cost (INR) |
| :--- | :--- | :--- |
| **OpenRouter LLM Inference** (Llama 3.3 70B / Claude 3.5 Sonnet) | Incremental AI usage (~600K–1M tokens/mo) | ₹1,500 – ₹3,000 |
| **Notion API** | Existing workspace integration | ₹0 (Included in Notion plan) |
| **Slack Web API** | Internal single-workspace bot | ₹0 (Included in Slack plan) |
| **Local / VM Runner Compute** (CLI execution or small t4g.nano/Railway node) | Execution compute | ₹0 – ₹800 |
| **Total Estimated Monthly Operating Cost** | — | **₹1,500 – ₹3,800 / month** |

*(Planning range; zero custom GPU or dedicated vector database costs required for V1).*
