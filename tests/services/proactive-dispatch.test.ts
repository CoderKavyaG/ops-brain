import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";
import { ConsoleNotificationAdapter } from "../../src/notifications/notification-service.js";
import { ProactiveDispatchService } from "../../src/services/proactive-dispatch-service.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";

describe("ProactiveDispatchService & Delivery Reliability (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let outbox: NotificationOutbox;
  let consoleAdapter: ConsoleNotificationAdapter;
  let auditLedger: AuditLedger;
  let dispatchService: ProactiveDispatchService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    outbox = new NotificationOutbox(storage);
    auditLedger = new AuditLedger(storage);
    consoleAdapter = new ConsoleNotificationAdapter(() => {});
    dispatchService = new ProactiveDispatchService(coordRepo, outbox, consoleAdapter, auditLedger);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("dispatches approved notifications through the durable outbox", async () => {
    const notif = coordRepo.proposeNotification({
      id: "notif-disp-1",
      eventType: "NEW_CRITICAL_RISK",
      riskId: "risk-100",
      recipientId: "usr-leo",
      channel: "CONSOLE",
      severity: "CRITICAL",
      title: "Critical Blocker Alert",
      messageText: "Root blocker detected",
      fingerprint: "fp-disp-1",
      status: "APPROVED",
    });

    const result = await dispatchService.dispatchNotification(notif);
    expect(result.success).toBe(true);
    expect(result.status).toBe("DISPATCHED");

    // Verify outbox record
    const dispatches = outbox.getAllDispatches();
    expect(dispatches.length).toBe(1);
    expect(dispatches[0].status).toBe("SENT");
    expect(dispatches[0].recipientId).toBe("usr-leo");

    // Verify notification record in repository
    const updated = coordRepo.getNotification("notif-disp-1");
    expect(updated?.status).toBe("DISPATCHED");
    expect(updated?.dispatchedAt).toBeDefined();
  });

  it("refuses to dispatch unapproved notifications", async () => {
    const notif = coordRepo.proposeNotification({
      id: "notif-pending-1",
      eventType: "NEW_HIGH_RISK",
      recipientId: "usr-maya",
      severity: "HIGH",
      title: "Pending alert",
      messageText: "Pending review",
      fingerprint: "fp-pending-1",
      status: "PENDING_APPROVAL",
    });

    const result = await dispatchService.dispatchNotification(notif);
    expect(result.success).toBe(false);
    expect(result.error).toContain("is not APPROVED");
  });

  it("prevents duplicate dispatch when outbox record was already delivered in prior run", async () => {
    const notif = coordRepo.proposeNotification({
      id: "notif-dup-1",
      eventType: "NEW_CRITICAL_RISK",
      recipientId: "usr-leo",
      severity: "CRITICAL",
      title: "First dispatch",
      messageText: "Text",
      fingerprint: "fp-dup-1",
      status: "APPROVED",
    });

    // First dispatch
    await dispatchService.dispatchNotification(notif);

    // Second dispatch attempt with same fingerprint
    const res2 = await dispatchService.dispatchNotification(notif);
    expect(res2.success).toBe(true);
    expect(res2.status).toBe("ALREADY_SENT");

    // Zero duplicate outbox rows
    const allDispatches = outbox.getAllDispatches();
    expect(allDispatches.length).toBe(1);
  });

  it("marks DELIVERY_UNCERTAIN and suppresses automatic resend if transport throws an exception", async () => {
    const throwingAdapter = {
      sendTaskNotification: async () => {
        throw new Error("Network connection dropped mid-call");
      },
      sendBatchNotifications: async () => [],
    };

    const uncertainService = new ProactiveDispatchService(coordRepo, outbox, throwingAdapter, auditLedger);

    const notif = coordRepo.proposeNotification({
      id: "notif-err-1",
      eventType: "NEW_CRITICAL_RISK",
      recipientId: "usr-leo",
      severity: "CRITICAL",
      title: "Uncertain dispatch",
      messageText: "Text",
      fingerprint: "fp-err-1",
      status: "APPROVED",
    });

    const res = await uncertainService.dispatchNotification(notif);
    expect(res.success).toBe(false);
    expect(res.status).toBe("DELIVERY_UNCERTAIN");

    const dispatchRecord = outbox.getDispatch(`op-notif:${notif.id}:${notif.fingerprint}`);
    expect(dispatchRecord?.status).toBe("DELIVERY_UNCERTAIN");
  });
});
