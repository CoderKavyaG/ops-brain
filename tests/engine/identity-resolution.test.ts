import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { IdentityResolver } from "../../src/engine/identity-resolver.js";

describe("IdentityResolver — Cross-Meeting Identity Resolution (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let resolver: IdentityResolver;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    resolver = new IdentityResolver(memory);

    // Setup initial directory
    memory.upsertPerson({
      id: "usr-maya",
      displayName: "Maya Patel",
      primaryEmail: "maya@example.com",
      role: "CEO",
      aliases: ["Maya", "Founder", "CEO"],
    });

    memory.upsertPerson({
      id: "usr-alex-m",
      displayName: "Alex Morgan",
      primaryEmail: "alex.m@example.com",
      role: "Product Manager",
      aliases: ["Alex M", "Morgan"],
    });

    memory.upsertPerson({
      id: "usr-alex-r",
      displayName: "Alex Rivera",
      primaryEmail: "alex.r@example.com",
      role: "Designer",
      aliases: ["Alex R", "Rivera"],
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("resolves person by exact canonical ID", () => {
    const res = resolver.resolveIdentity("usr-maya");
    expect(res.status).toBe("RESOLVED");
    expect(res.canonicalPersonId).toBe("usr-maya");
    expect(res.displayName).toBe("Maya Patel");
  });

  it("resolves person by exact email", () => {
    const res = resolver.resolveIdentity("maya@example.com");
    expect(res.status).toBe("RESOLVED");
    expect(res.canonicalPersonId).toBe("usr-maya");
  });

  it("resolves person by configured exact alias", () => {
    const res1 = resolver.resolveIdentity("Maya");
    expect(res1.status).toBe("RESOLVED");
    expect(res1.canonicalPersonId).toBe("usr-maya");

    const res2 = resolver.resolveIdentity("CEO");
    expect(res2.status).toBe("RESOLVED");
    expect(res2.canonicalPersonId).toBe("usr-maya");
  });

  it("explicit identity mapping takes precedence over default lookup", () => {
    memory.addIdentityMapping({
      rawMention: "the-boss",
      canonicalPersonId: "usr-maya",
      source: "MANUAL",
      confidence: 1.0,
    });

    const res = resolver.resolveIdentity("the-boss");
    expect(res.status).toBe("RESOLVED");
    expect(res.canonicalPersonId).toBe("usr-maya");
    expect(res.resolutionMethod).toBe("EXPLICIT_MAPPING");
  });

  it("ambiguous name matching multiple people returns AMBIGUOUS and does NOT falsely merge", () => {
    // Before alias 'Alex' is added to either, 'Alex' alone is unrecognized
    const res = resolver.resolveIdentity("Alex");
    expect(res.status).toBe("UNRESOLVED");
    expect(res.canonicalPersonId).toBeNull();
    expect(res.candidatePersonIds).toHaveLength(0);

    // If an alias 'Alex' is added to both, it flags multiple candidates
    memory.upsertPerson({
      id: "usr-alex-m",
      displayName: "Alex Morgan",
      primaryEmail: "alex.m@example.com",
      aliases: ["Alex", "Morgan"],
    });
    memory.upsertPerson({
      id: "usr-alex-r",
      displayName: "Alex Rivera",
      primaryEmail: "alex.r@example.com",
      aliases: ["Alex", "Rivera"],
    });

    const resAmbiguous = resolver.resolveIdentity("Alex");
    expect(resAmbiguous.status).toBe("AMBIGUOUS");
    expect(resAmbiguous.canonicalPersonId).toBeNull();
    expect(resAmbiguous.candidatePersonIds).toContain("usr-alex-m");
    expect(resAmbiguous.candidatePersonIds).toContain("usr-alex-r");
  });

  it("unrecognized mentions return UNRESOLVED", () => {
    const res = resolver.resolveIdentity("Stranger In Meeting");
    expect(res.status).toBe("UNRESOLVED");
    expect(res.canonicalPersonId).toBeNull();
  });

  it("collective and unassigned terms return UNASSIGNED", () => {
    expect(resolver.resolveIdentity("Team").status).toBe("UNASSIGNED");
    expect(resolver.resolveIdentity("everyone").status).toBe("UNASSIGNED");
    expect(resolver.resolveIdentity("TBD").status).toBe("UNASSIGNED");
    expect(resolver.resolveIdentity(null).status).toBe("UNASSIGNED");
  });
});
