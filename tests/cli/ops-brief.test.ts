import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { loadEnv, runOpsBrief } from "../../src/cli/ops-brief.js";

describe("Milestone 11: Ops Brief CLI Configuration & Validation", () => {
  let consoleErrorSpy: any;
  let processExitSpy: any;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    processExitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((code?: number | string | null | undefined) => {
        throw new Error(`process.exit: ${code}`);
      });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  describe("loadEnv", () => {
    it("returns empty tasksDbId when NOTION_TASKS_DATABASE_ID is not configured", () => {
      const env = loadEnv("/non-existent/.env", {
        NOTION_TOKEN: "secret_valid_token",
        NOTION_TASKS_DATABASE_ID: "",
      });

      expect(env.token).toBe("secret_valid_token");
      expect(env.tasksDbId).toBe("");
      // Invariant: Never silently fall back to developer workspace ID
      expect(env.tasksDbId).not.toBe("41e17b1995ed81be9738d63299cb2187");
    });

    it("returns explicitly configured tasksDbId when provided", () => {
      const env = loadEnv("/non-existent/.env", {
        NOTION_TOKEN: "secret_valid_token",
        NOTION_TASKS_DATABASE_ID: "my-custom-tasks-db-id",
        OPS_BRIEF_TIMEZONE: "America/New_York",
      });

      expect(env.token).toBe("secret_valid_token");
      expect(env.tasksDbId).toBe("my-custom-tasks-db-id");
      expect(env.timezone).toBe("America/New_York");
    });

    it("defaults timezone to Asia/Kolkata when unconfigured", () => {
      const env = loadEnv("/non-existent/.env", {
        NOTION_TOKEN: "secret_valid_token",
        NOTION_TASKS_DATABASE_ID: "my-tasks-db",
      });

      expect(env.timezone).toBe("Asia/Kolkata");
    });
  });

  describe("runOpsBrief validation guardrails", () => {
    it("fails immediately and exits with code 1 if NOTION_TOKEN is missing", async () => {
      await expect(
        runOpsBrief({
          envFilePath: "/non-existent/.env",
          envOverrides: {
            NOTION_TOKEN: "",
            NOTION_TASKS_DATABASE_ID: "valid-tasks-id",
          },
        })
      ).rejects.toThrow("process.exit: 1");

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[ERROR] NOTION_TOKEN is not configured")
      );
    });

    it("fails immediately and exits with code 1 if NOTION_TASKS_DATABASE_ID is missing", async () => {
      await expect(
        runOpsBrief({
          envFilePath: "/non-existent/.env",
          envOverrides: {
            NOTION_TOKEN: "secret_valid_token",
            NOTION_TASKS_DATABASE_ID: "",
          },
        })
      ).rejects.toThrow("process.exit: 1");

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("[ERROR] NOTION_TASKS_DATABASE_ID is not configured")
      );
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Please configure NOTION_TASKS_DATABASE_ID")
      );
    });
  });
});
