import { describe, it, expect } from "vitest";
import { resolveProject } from "../../src/resolvers/project.js";
import type { ProjectDirectory } from "../../src/contracts/index.js";

const testProjectDirectory: ProjectDirectory = [
  {
    id: "proj-auth",
    name: "Customer Authentication",
    code: "AUTH",
    aliases: ["login service", "sso revamp"],
    description: "OAuth2 and authentication systems",
  },
  {
    id: "proj-billing",
    name: "Billing & Subscriptions",
    code: "BILL",
    aliases: ["invoicing", "payments"],
    description: "Stripe and invoicing pipelines",
  },
  {
    id: "proj-portal",
    name: "Customer Portal",
    code: "PORTAL",
    aliases: ["payments"], // duplicate alias with billing for ambiguity test
  },
];

describe("Milestone 2: Project Resolver", () => {
  it("resolves by exact project name", () => {
    const result = resolveProject(
      "Customer Authentication",
      testProjectDirectory
    );
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedProjectId).toBe("proj-auth");
    expect(result.candidateProjectIds).toEqual(["proj-auth"]);
  });

  it("resolves by exact project code (case-insensitive)", () => {
    const result = resolveProject("auth", testProjectDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedProjectId).toBe("proj-auth");
  });

  it("resolves by configured alias", () => {
    const result = resolveProject("login service", testProjectDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedProjectId).toBe("proj-auth");
  });

  it("normalizes whitespace and case", () => {
    const result = resolveProject("   bIlL   ", testProjectDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedProjectId).toBe("proj-billing");
  });

  it("returns AMBIGUOUS when alias matches multiple projects", () => {
    const result = resolveProject("payments", testProjectDirectory);
    expect(result.status).toBe("AMBIGUOUS");
    expect(result.resolvedProjectId).toBeNull();
    expect(result.candidateProjectIds).toContain("proj-billing");
    expect(result.candidateProjectIds).toContain("proj-portal");
  });

  it("returns UNRESOLVED for an unknown project without fuzzy guessing", () => {
    const result = resolveProject("Customer Authenticate", testProjectDirectory);
    expect(result.status).toBe("UNRESOLVED");
    expect(result.resolvedProjectId).toBeNull();
    expect(result.candidateProjectIds).toEqual([]);
  });

  it("returns UNASSIGNED for missing or empty project expressions", () => {
    expect(resolveProject(null, testProjectDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedProjectId: null,
      rawMention: null,
      candidateProjectIds: [],
    });

    expect(resolveProject(undefined, testProjectDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedProjectId: null,
      rawMention: null,
      candidateProjectIds: [],
    });

    expect(resolveProject("   ", testProjectDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedProjectId: null,
      rawMention: null,
      candidateProjectIds: [],
    });
  });

  describe("Milestone 6.3: Project Alias Normalization & Generic Descriptor Stripping", () => {
    it.each([
      ["login service project", "proj-auth"],
      ["sso revamp initiative", "proj-auth"],
      ["Customer Portal programme", "proj-portal"],
      ["invoicing program", "proj-billing"],
    ])("strips generic descriptor from '%s' and resolves to %s", (mention, expectedId) => {
      const result = resolveProject(mention, testProjectDirectory);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedProjectId).toBe(expectedId);
    });

    it("prevents false matches when descriptor stripping leaves only generic word", () => {
      const result = resolveProject("project", testProjectDirectory);
      expect(result.status).toBe("UNRESOLVED");
      expect(result.resolvedProjectId).toBeNull();
    });

    it("prevents false matches for arbitrary suffixes not in controlled list", () => {
      const result = resolveProject("login service random", testProjectDirectory);
      expect(result.status).toBe("UNRESOLVED");
      expect(result.resolvedProjectId).toBeNull();
    });

    it("strictly prevents fuzzy matching or substring guessing", () => {
      // Substring "login" does not match alias "login service"
      const result = resolveProject("login", testProjectDirectory);
      expect(result.status).toBe("UNRESOLVED");
      expect(result.resolvedProjectId).toBeNull();
    });
  });
});
