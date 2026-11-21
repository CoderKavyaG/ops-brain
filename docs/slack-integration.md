# Slack Integration Guide (Milestone 10)

This document provides complete instructions for configuring, verifying, and maintaining the real outbound Slack notification integration in Ops Brain.

---

## 1. Architecture Overview

Ops Brain implements a single-workspace outbound Slack Web API integration using native Node.js `fetch`.
It dispatches structured Block Kit direct messages to task assignees only after tasks are explicitly approved by human reviewers and activated into `In Progress`.

```
Human Approval (Notion)
       │
       ▼
Task Activation (StateTransitionEngine)
       │
       ▼
WorkflowOrchestrator
       │
       ▼
SlackNotificationAdapter
       │─── 1. Check Assignee Exists (fail closed on unassigned)
       │─── 2. Intra-Process Deduplication (prevent double delivery)
       │─── 3. Resolve Notion UUID -> Slack User ID (SlackUserMappingProvider)
       │─── 4. conversations.open -> Obtain DM Channel ID
       │─── 5. chat.postMessage -> Deliver Block Kit Card
       ▼
Slack Web API (https://slack.com/api)
```

### Safety and Boundary Rules
1. **Outbound-only**: Ops Brain does not ingest inbound Slack webhooks, process interactive Slack buttons, or manage multi-tenant OAuth. No `SLACK_SIGNING_SECRET` or webhook endpoints are needed or exposed.
2. **Approval Gate**: Notifications are **never** dispatched during proposal extraction or while awaiting human review. A task must reach `Execution Status: In Progress` first.
3. **Fail-Closed Identity**: Notion user UUIDs are strictly mapped to Slack user IDs (`U0123456789`). The system never guesses, fuzzy-matches, or broadcasts unassigned tasks.
4. **Idempotency**: Intra-process deduplication cache suppresses duplicate dispatches if multiple orchestrator ticks process the same task ID.
5. **Zero Secret Leakage**: Bot tokens are never printed to console logs, error messages, or diagnostic events.

---

## 2. Slack App Setup and Scopes

To connect Ops Brain to your Slack workspace:

### Step A: Create a Slack App
1. Navigate to [api.slack.com/apps](https://api.slack.com/apps).
2. Click **Create New App** -> **From scratch**.
3. Name your app `Ops Brain` and select your development workspace.

### Step B: Configure Bot Token Scopes
1. In the sidebar under **Features**, select **OAuth & Permissions**.
2. Scroll down to **Scopes** -> **Bot Token Scopes** and add the minimum required scopes:
   - `chat:write`: Allows Ops Brain to post messages to conversations.
   - `im:write`: Allows Ops Brain to open direct message conversations with users.

> [!NOTE]
> User-directory read access (`users:read`) is **not** required. Recipient identity comes from the explicit Notion-member-ID to Slack-user-ID mapping in `SLACK_USER_MAPPING`, so Ops Brain does not query or scan the Slack workspace user directory.

### Step C: Install App to Workspace
1. Scroll to the top of **OAuth & Permissions** and click **Install to Workspace**.
2. Review permissions and authorize.
3. Copy the **Bot User OAuth Token** (starts with `xoxb-`).

---

## 3. Environment Configuration

Add the following variables to your `.env` file (see `.env.example`):

```bash
# Bot User OAuth Token with minimum required scopes: chat:write, im:write
SLACK_BOT_TOKEN=xoxb-your-slack-bot-token-here

# Flag to enable outbound Slack delivery
SLACK_NOTIFICATIONS_ENABLED=true

# Mapping from Notion Teammate UUID to Slack User ID
# Format: JSON object or comma-separated pairs
SLACK_USER_MAPPING={"f8d21a61-0ecb-4c5e-a379-db2652198a31":"U0123456789"}
```

### Finding Member IDs
- **Notion Member ID**: Open the Team Directory database or inspect the assignee property in a Notion task page.
- **Slack User ID**: In Slack, open the team member's profile -> click the three dots (`...`) -> select **Copy member ID** (format: `U0123456789`).

---

## 4. Error Handling and Resilience

`SlackApiClient` handles Slack Web API nuances robustly:

| Condition | Classification | Behavior |
| :--- | :--- | :--- |
| `invalid_auth`, `token_revoked`, `missing_scope` | Permanent Auth Error | Fails immediately without retry. Reports clear diagnostic. |
| `user_not_found`, `channel_not_found` | Permanent NotFound | Fails immediately. Informs operator of invalid mapping. |
| HTTP 429 (Rate Limit) | Transient Rate Limit | Reads `Retry-After` response header and backs off exponentially. |
| HTTP 500 / 502 / 503 / 504 | Transient Server Error | Retries up to 3 times with exponential jittered backoff. |
| Timeout / AbortController | Transient Timeout | Retries up to 3 times with backoff. |

> [!NOTE]
> Slack Web API returns HTTP 200 with `{ ok: false, error: "..." }` for business logic errors. Ops Brain parses every JSON response body and checks `data.ok === true` regardless of HTTP status code.

---

## 5. Verification and Testing

### Safe Unit and Integration Testing
Ops Brain tests mock native `fetch` entirely. Running the test suite **never** connects to Slack or consumes rate limits:

```bash
npm test tests/notifications/slack-notification-adapter.test.ts
```

### End-to-End Test Verification
When testing live credentials in a sandbox workspace:
1. Set `SLACK_NOTIFICATIONS_ENABLED=true` in `.env`.
2. Configure `SLACK_USER_MAPPING` with your own Notion ID and Slack User ID.
3. Run the workflow or demo CLI on an approved task.
4. Verify you receive the direct message card containing:
   - Task title and Notion deep-link
   - Assignee mention (`<@U...>`)
   - Due date and project name
   - Provenance evidence quote
