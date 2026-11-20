import { z } from "zod";

/**
 * Validates whether a given string is a recognized IANA timezone identifier.
 * Uses the runtime's native Intl API with zero external dependencies.
 */
export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || typeof tz !== "string" || tz.trim() === "") {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Schema for raw meeting input.
 * Strict: rejects unexpected fields to prevent silent parameter pollution.
 */
export const MeetingInputSchema = z
  .object({
    id: z.string().min(1, "Meeting id cannot be empty"),
    title: z.string().min(1, "Meeting title cannot be empty"),
    content: z.string().min(1, "Meeting content cannot be empty"),
    meetingDate: z
      .string()
      .datetime({ offset: true, message: "Invalid ISO 8601 meeting timestamp" }),
    timezone: z
      .string()
      .min(1, "Timezone cannot be empty")
      .refine(
        (tz) => tz === "UNKNOWN" || isValidIanaTimezone(tz),
        { message: "Invalid IANA timezone (or 'UNKNOWN')" }
      ),
    attendees: z.array(z.string().min(1)).optional(),
  })
  .strict();

export type MeetingInput = z.infer<typeof MeetingInputSchema>;

/**
 * Schema for team directory member used for deterministic owner resolution.
 */
export const TeamMemberSchema = z
  .object({
    id: z.string().min(1, "Team member ID cannot be empty"),
    name: z.string().min(1, "Team member name cannot be empty"),
    email: z.string().email("Invalid team member email address"),
    role: z.string().optional(),
    aliases: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamDirectorySchema = z.array(TeamMemberSchema);
export type TeamDirectory = z.infer<typeof TeamDirectorySchema>;

/**
 * Schema for project directory entry used for deterministic project resolution.
 */
export const ProjectSchema = z
  .object({
    id: z.string().min(1, "Project ID cannot be empty"),
    name: z.string().min(1, "Project name cannot be empty"),
    code: z.string().min(1, "Project code cannot be empty"),
    aliases: z.array(z.string().min(1)).default([]),
    description: z.string().optional(),
  })
  .strict();

export type Project = z.infer<typeof ProjectSchema>;

export const ProjectDirectorySchema = z.array(ProjectSchema);
export type ProjectDirectory = z.infer<typeof ProjectDirectorySchema>;
