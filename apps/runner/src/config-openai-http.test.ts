import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

const baseEnv = {
  WORKER_URL: "https://worker.invalid",
  RUNNER_AUTH_TOKEN: "dummy",
  RUNNER_ID: "test-runner",
  RUNTIME_ENV_ID: "test",
  RUNNER_STATE_DIR: "/unused/df26/state",
  RUNNER_TMP_DIR: "/unused/df26/tmp",
  RUNNER_OPENAI_HTTP: "1",
  RUNNER_GEMINI_ACP: "1",
  RUNNER_CODEX_APPSERVER: "1",
};

describe("loadConfig: RUNNER_OPENAI_HTTP_TOOL_MAX_ROUNDS", () => {
  it("defaults to 8 when unset", () => {
    expect(loadConfig(baseEnv).openAiHttpToolMaxRounds).toBe(8);
  });

  it.each([
    ["0", 0],
    ["3", 3],
    ["-1", 8],
    ["abc", 8],
    ["1.5", 8],
    ["", 8],
    ["   ", 8],
    ["Infinity", 8],
    ["9007199254740992", 8],
  ] as const)("maps %j to %i", (raw, expected) => {
    const config = loadConfig({ ...baseEnv, RUNNER_OPENAI_HTTP_TOOL_MAX_ROUNDS: raw });
    expect(config.openAiHttpToolMaxRounds).toBe(expected);
  });

  it("still rejects zero for a positive-only option", () => {
    expect(loadConfig({ ...baseEnv, RUNNER_MAX_SLOTS_TOTAL: "0" }).maxSlotsTotal).toBe(2);
  });
});
