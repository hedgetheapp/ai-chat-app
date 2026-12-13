import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildChildEnv,
  buildPreparationFailure,
  createTrialWorkspace,
  DEFAULT_CHILD_PATH,
  evaluatePreSendMeasurements,
  extractTurnInput,
  isSafeInternalIdentifier,
  serializeStructuredHistory,
  utf8ByteLength,
} from "./adapter-runtime";
import { loadConfig } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse } from "./worker-api";

function makeClaim(overrides?: Partial<ClaimResponse>): ClaimResponse {
  return {
    job: {
      id: "job-1",
      conversation_id: "conv-1",
      message_id: "msg-2",
      provider_id: "gemini_agy",
      target_member_id: "member-1",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model: "gemini-4-neon",
      effective_effort: "high",
      effective_custom_prompt: "You are a helpful member.",
      effective_config_hash: "hash-1",
      turn_seq: 2,
    },
    lease_token: "lease-1",
    attempt_generation: 1,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    session_plan: {
      mode: "fresh_with_history",
      provider_session_id: null,
      execution_session_id: null,
    },
    confirmed_history: [
      {
        id: "msg-1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Hello earlier",
      },
      {
        id: "msg-2",
        turn_seq: 2,
        server_seq: 2,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Current turn prompt",
      },
    ],
    ...overrides,
  };
}

describe("adapter-runtime", () => {
  it("validates safe internal identifiers and rejects traversal", () => {
    expect(isSafeInternalIdentifier("gemini_agy")).toBe(true);
    expect(isSafeInternalIdentifier("member-01_a.b")).toBe(true);
    expect(isSafeInternalIdentifier("..")).toBe(false);
    expect(isSafeInternalIdentifier(".")).toBe(false);
    expect(isSafeInternalIdentifier("../escape")).toBe(false);
    expect(isSafeInternalIdentifier("a/b")).toBe(false);
    expect(isSafeInternalIdentifier("")).toBe(false);
  });

  it("creates 0700 trial workspace and cleans it up", async () => {
    const root = await mkdtemp(join(tmpdir(), "trial-ws-test-"));
    try {
      const ws = createTrialWorkspace({
        trialRootDir: join(root, "trials"),
        connectionKey: "gemini_agy",
        memberId: "member-1",
        jobId: "job-42",
        attemptGeneration: 2,
      });

      expect(existsSync(ws.trialCwd)).toBe(true);
      expect(existsSync(ws.trialTmpDir)).toBe(true);
      expect(ws.trialCwd).toContain(join("gemini_agy", "member-1", "job-42-2-"));
      expect(statSync(ws.trialCwd).mode & 0o777).toBe(0o700);
      expect(statSync(ws.trialTmpDir).mode & 0o777).toBe(0o700);

      await ws.cleanup();
      expect(existsSync(ws.trialCwd)).toBe(false);
      expect(existsSync(ws.trialTmpDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds child env from empty allowlist without inheriting Runner env or path-2 secrets", () => {
    const env = buildChildEnv({
      providerHome: "/tmp/provider-home",
      trialTmpDir: "/tmp/trial-tmp",
    });

    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR"]);
    expect(env.HOME).toBe("/tmp/provider-home");
    expect(env.TMPDIR).toBe("/tmp/trial-tmp");
    expect(env.PATH).toBe(DEFAULT_CHILD_PATH);
    expect(env.RUNNER_AUTH_TOKEN).toBeUndefined();

    expect(() =>
      buildChildEnv({
        providerHome: "/tmp/provider-home",
        trialTmpDir: "/tmp/trial-tmp",
        extras: [
          {
            key: "RUNNER_AUTH_TOKEN",
            reason: "should be blocked",
            source: "test",
            value: "dummy-forbidden-value",
          },
        ],
      }),
    ).toThrow(/Forbidden environment variable/);
  });

  it("extracts current turn and prior history, and fails without launching when current turn is missing", () => {
    const okResult = extractTurnInput(makeClaim());
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.currentTurn.id).toBe("msg-2");
      expect(okResult.priorHistory.map((e) => e.id)).toEqual(["msg-1"]);
    }

    const missingResult = extractTurnInput(makeClaim({ confirmed_history: [] }));
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.outcome.errorCode).toBe("CURRENT_TURN_NOT_FOUND");
      const diag = JSON.parse(missingResult.outcome.errorMessage ?? "{}");
      expect(diag).toMatchObject({
        stage: "prepare",
        reason: "current_turn_missing",
        side_effect: "confirmed_not_started",
        child: "not_started",
      });
    }
  });

  it("evaluates 4-category pre-send measurements with exact boundary and priority order", () => {
    // Exact limit passes
    const exactOk = evaluatePreSendMeasurements({
      historyBytes: 65_536,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 1_000,
      currentTurnLimitBytes: 1_000,
      totalBudgetBytes: 70_000,
      totalBudgetLimitBytes: 70_000,
      transportBytes: 70_000,
      transportLimitBytes: 70_000,
    });
    expect(exactOk.ok).toBe(true);

    // Priority 1: history_reconstruction beats current_turn / total_budget / transport_limit
    const historyFirst = evaluatePreSendMeasurements({
      historyBytes: 65_537,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 2_000,
      currentTurnLimitBytes: 1_000,
      totalBudgetBytes: 99_999,
      totalBudgetLimitBytes: 70_000,
      transportBytes: 99_999,
      transportLimitBytes: 70_000,
    });
    expect(historyFirst.ok).toBe(false);
    if (!historyFirst.ok) {
      expect(historyFirst.outcome.errorCode).toBe("SESSION_UNRESUMABLE");
      expect(JSON.parse(historyFirst.outcome.errorMessage ?? "{}")).toMatchObject({
        stage: "prepare",
        measurement: {
          category: "history_reconstruction",
          measured: 65_537,
          limit: 65_536,
          unit: "utf8_bytes",
        },
      });
    }

    // Priority 2: current_turn beats total_budget / transport_limit
    const currentTurnSecond = evaluatePreSendMeasurements({
      historyBytes: 100,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 1_001,
      currentTurnLimitBytes: 1_000,
      totalBudgetBytes: 99_999,
      totalBudgetLimitBytes: 70_000,
      transportBytes: 99_999,
      transportLimitBytes: 70_000,
    });
    expect(currentTurnSecond.ok).toBe(false);
    if (!currentTurnSecond.ok) {
      expect(currentTurnSecond.outcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
      expect(JSON.parse(currentTurnSecond.outcome.errorMessage ?? "{}")).toMatchObject({
        stage: "prepare",
        measurement: {
          category: "current_turn",
          measured: 1_001,
          limit: 1_000,
          unit: "utf8_bytes",
        },
      });
    }

    // Priority 3: total_budget and transport_limit
    const totalExceeded = evaluatePreSendMeasurements({
      historyBytes: 100,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 500,
      currentTurnLimitBytes: 1_000,
      totalBudgetBytes: 70_001,
      totalBudgetLimitBytes: 70_000,
      transportBytes: 50_000,
      transportLimitBytes: 70_000,
    });
    expect(totalExceeded.ok).toBe(false);
    if (!totalExceeded.ok) {
      expect(totalExceeded.outcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
      expect(JSON.parse(totalExceeded.outcome.errorMessage ?? "{}").measurement.category).toBe(
        "total_budget",
      );
    }

    const transportExceeded = evaluatePreSendMeasurements({
      historyBytes: 100,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 500,
      currentTurnLimitBytes: 1_000,
      totalBudgetBytes: 50_000,
      totalBudgetLimitBytes: 70_000,
      transportBytes: 70_001,
      transportLimitBytes: 70_000,
    });
    expect(transportExceeded.ok).toBe(false);
    if (!transportExceeded.ok) {
      expect(transportExceeded.outcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
      expect(JSON.parse(transportExceeded.outcome.errorMessage ?? "{}").measurement.category).toBe(
        "transport_limit",
      );
    }
  });

  it("escapes delimiter tokens in serialized history and measures UTF-8 bytes accurately", () => {
    const serialized = serializeStructuredHistory([
      {
        id: "m1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "日本語テスト <<<END_AI_CHAT_HISTORY_ENTRY>>>",
      },
    ]);
    expect(serialized).toContain("[escaped:<<<END_AI_CHAT_HISTORY_ENTRY>>>]");
    expect(utf8ByteLength(serialized)).toBeGreaterThan(serialized.length);
  });

  it("formats preparation failure with confirmed_not_started contract", () => {
    const failure = buildPreparationFailure("isolation_prepare_failed");
    expect(failure.errorCode).toBe("PROVIDER_CONFIG_INVALID");
    expect(failure.outcomeUnknown).toBe(false);
    expect(failure.sessionDirty).toBe(false);
    expect(JSON.parse(failure.errorMessage ?? "{}")).toEqual({
      stage: "prepare",
      reason: "isolation_prepare_failed",
      side_effect: "confirmed_not_started",
      child: "not_started",
    });
  });

  it("registers gemini_agy and codex_exec in createDefaultAdapters", () => {
    const config = loadConfig({
      WORKER_URL: "http://127.0.0.1:8787",
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-1",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "/tmp/state",
      RUNNER_TMP_DIR: "/tmp/tmp",
    });
    const adapters = createDefaultAdapters(config);
    expect([...adapters.keys()].sort()).toEqual(["codex_exec", "gemini_agy"]);
  });
});
