import type {
  ProjectDirectory,
  ResolvedProject,
} from "../contracts/index.js";

const GENERIC_PROJECT_DESCRIPTORS = [
  "project",
  "initiative",
  "programme",
  "program",
];

/**
 * Strips controlled generic trailing descriptors such as:
 * - "project" (e.g. "brand expansion project" -> "brand expansion")
 * - "initiative" (e.g. "security hardening initiative" -> "security hardening")
 * - "programme" / "program" (e.g. "growth program" -> "growth")
 *
 * Preserves the original token if stripping leaves an empty string.
 */
export function stripGenericProjectDescriptors(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const regex = new RegExp(
    `\\s+(?:${GENERIC_PROJECT_DESCRIPTORS.join("|")})$`,
    "i"
  );
  const stripped = trimmed.replace(regex, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

/**
 * Deterministically resolves a raw project mention against the supplied Project Directory.
 *
 * Rules:
 * - Trims and normalizes case and whitespace.
 * - Matches normalized exact project names.
 * - Matches normalized exact project codes.
 * - Matches normalized exact configured aliases.
 * - Supports controlled removal of generic trailing descriptors ("project", "initiative", "programme", "program").
 * - Missing or empty mention returns UNASSIGNED.
 * - Multiple matches return AMBIGUOUS with candidate IDs.
 * - No matches return UNRESOLVED.
 * - NEVER uses fuzzy matching or substring-based project guessing.
 */
export function resolveProject(
  rawProject: string | null | undefined,
  projectDirectory: ProjectDirectory
): ResolvedProject {
  if (rawProject === null || rawProject === undefined) {
    return {
      status: "UNASSIGNED",
      resolvedProjectId: null,
      rawMention: null,
      candidateProjectIds: [],
    };
  }

  const rawTrimmed = rawProject.trim();
  if (rawTrimmed === "") {
    return {
      status: "UNASSIGNED",
      resolvedProjectId: null,
      rawMention: null,
      candidateProjectIds: [],
    };
  }

  const normalizedMention = rawTrimmed.toLowerCase();
  const strippedMention = stripGenericProjectDescriptors(rawTrimmed).toLowerCase();

  const matchingProjects = projectDirectory.filter((project) => {
    const normalizedName = project.name.trim().toLowerCase();
    const normalizedCode = project.code.trim().toLowerCase();
    const normalizedAliases = project.aliases.map((alias) =>
      alias.trim().toLowerCase()
    );

    // 1. Exact match on raw mention
    const exactMatch =
      normalizedMention === normalizedName ||
      normalizedMention === normalizedCode ||
      normalizedAliases.includes(normalizedMention);

    if (exactMatch) return true;

    // 2. Normalized exact match after controlled removal of generic trailing descriptors
    if (strippedMention !== normalizedMention) {
      return (
        strippedMention === normalizedName ||
        strippedMention === normalizedCode ||
        normalizedAliases.includes(strippedMention)
      );
    }

    return false;
  });

  if (matchingProjects.length === 1) {
    const matched = matchingProjects[0];
    return {
      status: "RESOLVED",
      resolvedProjectId: matched.id,
      rawMention: rawTrimmed,
      candidateProjectIds: [matched.id],
    };
  }

  if (matchingProjects.length > 1) {
    return {
      status: "AMBIGUOUS",
      resolvedProjectId: null,
      rawMention: rawTrimmed,
      candidateProjectIds: matchingProjects.map((p) => p.id),
    };
  }

  return {
    status: "UNRESOLVED",
    resolvedProjectId: null,
    rawMention: rawTrimmed,
    candidateProjectIds: [],
  };
}
