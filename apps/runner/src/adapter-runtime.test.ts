import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeDeltaHistory,
  analyzeSessionHistory,
  buildChildEnv,
  buildPreparationFailure,
  checkRequiredIncluded,
  createTrialWorkspace,
  DEFAULT_CHILD_PATH,
  ensurePrivateDirectory,
  escapeSectionContent,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
  isExecutableFile,
  isSafeInternalIdentifier,
  isValidSessionRecord,
  managedProcessHandle,
  mergeAppendedIds,
  readJsonRecordSync,
  serializeAuxiliaryContext,
  serializeStructuredHistory,
  utf8ByteLength,
  writeJsonRecordSync,
} from "./adapter-runtime";
import { loadConfig, resolveAdapterConfig } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse, HistoryEntry } from "./worker-api";

function makeClaim(overrides?: Partial<ClaimResponse>): ClaimResponse {
  return {
    job: {
      id: "job-1",
      conversation_id: "conv-1",
      message_id: "msg-2",
      provider_id: "gemini_agy",
      provider_key: "gemini_agy",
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

function historyEntry(
  id: string,
  turnSeq: number,
  contentMd: string,
  senderType: HistoryEntry["sender_type"] = "user",
  senderMemberId: string | null = null,
): HistoryEntry {
  return {
    id,
    turn_seq: turnSeq,
    server_seq: turnSeq,
    sender_type: senderType,
    sender_member_id: senderMemberId,
    content_md: contentMd,
  };
}

describe("session state records", () => {
  const codex = { idField: "threadId", levelField: "effort" } as const;
  const gemini = { idField: "sessionId", levelField: "thoughtLevel" } as const;
  const legacy = {
    conversationId: "conversation",
    memberId: "member",
    model: "model",
    customPromptHash: "hash",
    creationPriorIds: ["first"],
    absorbed: [{ messageId: "second", responseMd: "reply" }],
    turnCount: 1,
    createdAtMs: 0,
    lastUsedAtMs: 1,
    hostGeneration: 0,
  };

  it("selects the matching provider fields without requiring newer optional fields", () => {
    for (const [fields, other] of [
      [codex, gemini],
      [gemini, codex],
    ] as const) {
      const withId = { ...legacy, [fields.idField]: "id" };
      const record = { ...withId, [fields.levelField]: null };
      expect(isValidSessionRecord(record, fields)).toBe(true);
      expect(isValidSessionRecord({ ...record, [fields.levelField]: "high" }, fields)).toBe(true);
      const current = { ...record, appendedIds: ["third"], auxiliaryHash: "aux" };
      expect(isValidSessionRecord(current, fields)).toBe(true);
      expect(isValidSessionRecord(record, other)).toBe(false);
      expect(isValidSessionRecord(withId, fields)).toBe(false);
      expect(isValidSessionRecord({ ...withId, [other.levelField]: "high" }, fields)).toBe(false);
      const wrongId = { ...legacy, [other.idField]: "id", [fields.levelField]: null };
      expect(isValidSessionRecord(wrongId, fields)).toBe(false);
      expect(isValidSessionRecord({ ...record, [fields.idField]: "  " }, fields)).toBe(false);
      expect(isValidSessionRecord({ ...record, appendedIds: [1] }, fields)).toBe(false);
      expect(isValidSessionRecord({ ...record, auxiliaryHash: 1 }, fields)).toBe(false);
      for (const value of [null, undefined, [], "text", 1]) {
        expect(isValidSessionRecord(value, fields)).toBe(false);
      }
    }
  });

  it("accepts optional sync metadata and rejects malformed values for either provider", () => {
    for (const fields of [codex, gemini] as const) {
      const record = { ...legacy, [fields.idField]: "id", [fields.levelField]: null };
      expect(isValidSessionRecord(record, fields)).toBe(true);
      const current = {
        ...record,
        syncedFingerprint: "fingerprint",
        syncedThroughTurnSeq: 0,
        syncedThroughServerSeq: 12,
        absorbed: [{ messageId: "second", responseMd: "reply", resultMessageId: "reply-id" }],
      };
      expect(isValidSessionRecord(current, fields)).toBe(true);
      for (const invalid of [
        { syncedFingerprint: 7 },
        { syncedThroughTurnSeq: "1" },
        { syncedThroughServerSeq: null },
        { syncedThroughTurnSeq: -1 },
        { syncedThroughServerSeq: 2.5 },
        { absorbed: [{ messageId: "second", responseMd: "reply", resultMessageId: 7 }] },
      ]) {
        expect(isValidSessionRecord({ ...current, ...invalid }, fields)).toBe(false);
      }
    }
  });

  it("preserves JSON read errors and private file modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-session-record-"));
    try {
      const dir = ensurePrivateDirectory(join(root, "sessions"));
      const file = join(dir, "record.json");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(readJsonRecordSync(file)).toBeUndefined();
      await writeFile(file, "{");
      expect(readJsonRecordSync(file)).toBeUndefined();
      await writeFile(file, "[]");
      expect(readJsonRecordSync(file)).toBeUndefined();
      expect(() => readJsonRecordSync(join(file, "child"))).toThrow();
      writeJsonRecordSync(file, legacy);
      expect(readJsonRecordSync(file)).toEqual(legacy);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["record.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves an existing non-empty directory when JSON replacement is rejected", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-session-record-"));
    try {
      const dir = ensurePrivateDirectory(join(root, "sessions"));
      const target = ensurePrivateDirectory(join(dir, "record.json"));
      const keep = join(target, "keep.txt");
      const content = "keep this content\n";
      await writeFile(keep, content);
      let failure: unknown;
      try {
        writeJsonRecordSync(target, { value: "replacement" });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ syscall: "rename" });
      expect(statSync(target).isDirectory()).toBe(true);
      expect(readdirSync(target)).toEqual(["keep.txt"]);
      expect(statSync(keep).isFile()).toBe(true);
      expect(await readFile(keep, "utf8")).toBe(content);
      expect(readdirSync(dir)).toEqual(["record.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("delta history evidence", () => {
  const empty = { creationPriorIds: [], absorbed: [], appendedIds: [] };
  const pair = { messageId: "q", resultMessageId: "r" };
  const pair2 = { messageId: "q2", resultMessageId: "r2" };

  it("consumes interleaved sent evidence without emitting any IDs", () => {
    expect(
      analyzeDeltaHistory({
        baseEntryIds: ["a", "c", "q", "r", "d", "b", "q2", "r2"],
        creationPriorIds: ["c", "d"],
        absorbed: [pair, pair2],
        appendedIds: ["a", "b"],
      }),
    ).toEqual({ ok: true, unsentIds: [] });
  });

  it("uses only the next creation ID, not unordered set membership", () => {
    expect(
      analyzeDeltaHistory({
        ...empty,
        baseEntryIds: ["c2", "c1", "other"],
        creationPriorIds: ["c1", "c2"],
      }),
    ).toEqual({ ok: true, unsentIds: ["c2", "other"] });
    expect(
      analyzeDeltaHistory({
        ...empty,
        baseEntryIds: ["c1", "c2"],
        creationPriorIds: ["c1", "c2"],
      }),
    ).toEqual({ ok: true, unsentIds: [] });
  });

  it("consumes the immediate committed reply together with its origin", () => {
    expect(analyzeDeltaHistory({ ...empty, baseEntryIds: ["q", "r"], absorbed: [pair] })).toEqual({
      ok: true,
      unsentIds: [],
    });
  });

  it("rejects a legacy pair with no stored reply ID even if a reply follows", () => {
    expect(
      analyzeDeltaHistory({ ...empty, baseEntryIds: ["q", "r"], absorbed: [{ messageId: "q" }] }),
    ).toEqual({ ok: false });
  });

  it("rejects a mismatched, nonadjacent or missing reply", () => {
    for (const baseEntryIds of [["q", "other"], ["q", "other", "r"], ["q"]]) {
      expect(analyzeDeltaHistory({ ...empty, baseEntryIds, absorbed: [pair] })).toEqual({
        ok: false,
      });
    }
  });

  it("rejects out-of-order or already consumed origins", () => {
    for (const baseEntryIds of [
      ["q2", "r2", "q", "r"],
      ["q", "r", "q", "r", "q2", "r2"],
    ]) {
      expect(analyzeDeltaHistory({ ...empty, baseEntryIds, absorbed: [pair, pair2] })).toEqual({
        ok: false,
      });
    }
  });

  it("rejects reversed, repeated or absent appended IDs", () => {
    for (const baseEntryIds of [["b", "a"], ["a", "a", "b"], ["a"]]) {
      expect(analyzeDeltaHistory({ ...empty, baseEntryIds, appendedIds: ["a", "b"] })).toEqual({
        ok: false,
      });
    }
  });

  it("returns the unsent leading ID even if every later entry was sent", () => {
    expect(
      analyzeDeltaHistory({
        baseEntryIds: ["old", "c", "q", "r", "a"],
        creationPriorIds: ["c"],
        absorbed: [pair],
        appendedIds: ["a"],
      }),
    ).toEqual({ ok: true, unsentIds: ["old"] });
  });

  it("treats an isolated reply ID as unsent, including before and after the recorded pair", () => {
    expect(
      analyzeDeltaHistory({
        ...empty,
        baseEntryIds: ["r", "x", "q", "r", "y", "r"],
        absorbed: [pair],
      }),
    ).toEqual({ ok: true, unsentIds: ["r", "x", "y", "r"] });
  });

  it("rejects an unconsumed absorbed pair rather than returning a partial unsent list", () => {
    expect(
      analyzeDeltaHistory({
        ...empty,
        baseEntryIds: ["unknown", "q", "r"],
        absorbed: [pair, pair2],
      }),
    ).toEqual({ ok: false });
  });
});

describe("required history inclusion", () => {
  it("accepts full coverage, extra included IDs and an empty required list", () => {
    expect(checkRequiredIncluded(["a", "b"], ["b", "other", "a"])).toEqual({ ok: true });
    expect(checkRequiredIncluded([], [])).toEqual({ ok: true });
  });

  it("returns only omitted required IDs in their required order", () => {
    expect(checkRequiredIncluded(["c", "a", "b"], ["b", "other"])).toEqual({
      ok: false,
      droppedIds: ["c", "a"],
    });
    expect(checkRequiredIncluded(["b", "a"], [])).toEqual({ ok: false, droppedIds: ["b", "a"] });
  });
});

describe("adapter-runtime", () => {
  it("keeps diagnostics parseable when the signal alone fills the executor budget", () => {
    const diagnostic = {
      stage: "collect",
      reason: "non_zero_exit",
      side_effect: "unknown",
      child: "exited",
      exit_code: 1,
      signal: "s".repeat(500),
    } as const;
    expect(JSON.stringify(diagnostic).length).toBeGreaterThan(500);
    const msg = formatFailureDiagnostic(diagnostic);
    expect(msg.length).toBeLessThanOrEqual(500);
    expect(JSON.parse(msg.slice(0, 500))).toEqual({
      stage: "collect",
      reason: "diagnostic_oversize",
      side_effect: "unknown",
      child: "exited",
    });
  });

  it.each([
    { size: 500, withAtoms: false },
    { size: 500, withAtoms: true },
    { size: 501, withAtoms: false },
    { size: 501, withAtoms: true },
  ])("bounds exact serialized base $size with atoms=$withAtoms", ({ size, withAtoms }) => {
    const empty = {
      stage: "collect",
      reason: "",
      side_effect: "unknown",
      child: "exited",
      exit_code: 1,
    } as const;
    const original = { ...empty, reason: "r".repeat(size - JSON.stringify(empty).length) };
    const oldBase = JSON.stringify(original);
    expect(oldBase.length).toBe(size);
    const msg = formatFailureDiagnostic({
      ...original,
      ...(withAtoms ? { chatgpt_error: { kind: "tls_error" as const } } : {}),
    });
    expect(msg.length).toBeLessThanOrEqual(500);
    const parsed = JSON.parse(msg.slice(0, 500));
    if (size === 500) {
      expect(msg).toBe(oldBase);
      expect(parsed).toEqual(original);
    } else {
      expect(parsed).toEqual({
        stage: "collect",
        reason: "diagnostic_oversize",
        side_effect: "unknown",
        child: "exited",
      });
    }
  });

  it("uses the serialized length, including quotes and backslashes, before reporting", () => {
    const status = '"\\'.repeat(110);
    const diagnostic = {
      stage: "send",
      reason: "provider_bad_request",
      side_effect: "confirmed_occurred",
      child: "unconfirmed",
      provider_status: status,
    } as const;
    const unescapedSize =
      JSON.stringify({ ...diagnostic, provider_status: "" }).length + status.length;
    expect(unescapedSize).toBeLessThan(500);
    expect(JSON.stringify(diagnostic).length).toBeGreaterThan(500);
    const msg = formatFailureDiagnostic(diagnostic);
    expect(msg.length).toBeLessThanOrEqual(500);
    expect(JSON.parse(msg.slice(0, 500))).toEqual({
      stage: "send",
      reason: "diagnostic_oversize",
      side_effect: "confirmed_occurred",
      child: "unconfirmed",
    });
  });

  it("keeps ordinary ChatGPT failure and shared preparation JSON byte-for-byte", () => {
    const msg = formatFailureDiagnostic({
      stage: "collect",
      reason: "non_zero_exit",
      side_effect: "unknown",
      child: "exited",
      exit_code: 1,
      signal: null,
    });
    expect(msg).toBe(
      '{"stage":"collect","reason":"non_zero_exit","side_effect":"unknown","child":"exited","exit_code":1,"signal":null}',
    );
    expect(buildPreparationFailure("binary_not_found").errorMessage).toBe(
      '{"stage":"prepare","reason":"binary_not_found","side_effect":"confirmed_not_started","child":"not_started"}',
    );
    const measured = evaluatePreSendMeasurements({
      historyBytes: 3,
      historyLimitBytes: 2,
      checkHistory: true,
      currentTurnBytes: 1,
      currentTurnLimitBytes: 5,
      totalBudgetBytes: 4,
      totalBudgetLimitBytes: 5,
      transportBytes: 4,
      transportLimitBytes: 5,
    });
    if (measured.ok) throw new Error("fixture must exceed the history limit");
    expect(measured.outcome.errorMessage).toBe(
      '{"stage":"prepare","reason":"history_limit_exceeded","side_effect":"confirmed_not_started","child":"not_started",' +
        '"measurement":{"category":"history_reconstruction","measured":3,"limit":2,"unit":"utf8_bytes",' +
        '"breakdown":{"history":3,"auxiliary":0,"limit":2,"unit":"utf8_bytes"}}}',
    );
  });

  it.each([null, undefined, 0])(
    "never serializes optional ChatGPT atoms without nonzero exit: %s",
    (code) => {
      const original = {
        stage: "collect",
        reason: "non_zero_exit",
        side_effect: "unknown",
        child: "exited",
        ...(code === undefined ? {} : { exit_code: code }),
      } as const;
      const msg = formatFailureDiagnostic({ ...original, chatgpt_error: { kind: "tls_error" } });
      expect(msg).toBe(JSON.stringify(original));
    },
  );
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

  it("escapes delimiter tokens without leaving the original token intact and measures UTF-8 bytes accurately", () => {
    const token = "<<<END_AI_CHAT_HISTORY_ENTRY>>>";
    const escaped = escapeSectionContent(`before ${token} after`, token);
    expect(escaped).not.toContain(token);

    const serialized = serializeStructuredHistory([
      {
        id: "m1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: `日本語テスト ${token}`,
      },
    ]);
    // The serialized output contains the structural closing delimiter once, not in the escaped body.
    expect(serialized.split(token)).toHaveLength(2);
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

  it("registers all default adapters in createDefaultAdapters", () => {
    const config = loadConfig({
      WORKER_URL: "http://127.0.0.1:8787",
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-1",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "/tmp/state",
      RUNNER_TMP_DIR: "/tmp/tmp",
    });
    const adapters = createDefaultAdapters(config);
    expect([...adapters.keys()].sort()).toEqual([
      "chatgpt_plan",
      "codex_exec",
      "gemini_agy",
      "muse_gadget",
    ]);
  });

  it("normalizes relative adapter paths to absolute paths in resolveAdapterConfig (I-01)", () => {
    const config = loadConfig({
      WORKER_URL: "http://127.0.0.1:8787",
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-rel",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "./rel-state",
      RUNNER_TMP_DIR: "./rel-tmp",
      RUNNER_PROVIDER_HOMES_ROOT: "./rel-homes",
      AGY_BIN: "./bin/agy",
      CODEX_BIN: "./bin/codex",
    });
    const resolved = resolveAdapterConfig(config);
    expect(isAbsolute(resolved.providerHomesRoot)).toBe(true);
    expect(isAbsolute(resolved.trialRootDir)).toBe(true);
    expect(isAbsolute(resolved.agyBin)).toBe(true);
    expect(isAbsolute(resolved.codexBin)).toBe(true);
  });

  it("rejects adapter timeout below 1000ms and accepts 1000ms and 1999ms (I-04)", () => {
    const baseEnv = {
      WORKER_URL: "http://127.0.0.1:8787",
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-timeout",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "/tmp/state",
      RUNNER_TMP_DIR: "/tmp/tmp",
    };

    expect(() => loadConfig({ ...baseEnv, RUNNER_ADAPTER_TIMEOUT_MS: "999" })).toThrow(
      /RUNNER_ADAPTER_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...baseEnv, RUNNER_ADAPTER_TIMEOUT_MS: "1" })).toThrow(
      /RUNNER_ADAPTER_TIMEOUT_MS/,
    );

    const cfg1000 = loadConfig({ ...baseEnv, RUNNER_ADAPTER_TIMEOUT_MS: "1000" });
    expect(resolveAdapterConfig(cfg1000).adapterTimeoutMs).toBe(1000);

    const cfg1999 = loadConfig({ ...baseEnv, RUNNER_ADAPTER_TIMEOUT_MS: "1999" });
    expect(resolveAdapterConfig(cfg1999).adapterTimeoutMs).toBe(1999);

    expect(() => resolveAdapterConfig({ ...cfg1000, adapterTimeoutMs: 999 })).toThrow(
      /adapterTimeoutMs/,
    );
  });

  it("cleans up partially created trial workspace when creation fails mid-way (M-01)", async () => {
    const root = await mkdtemp(join(tmpdir(), "trial-ws-partial-"));
    const trialRootDir = join(root, "trials");
    await mkdir(trialRootDir, { recursive: true });
    // Block trialTmpDir creation by placing a regular file at <trialRootDir>/.tmp
    await writeFile(join(trialRootDir, ".tmp"), "blocker");

    try {
      expect(() =>
        createTrialWorkspace({
          trialRootDir,
          connectionKey: "gemini_agy",
          memberId: "member-1",
          jobId: "job-partial",
          attemptGeneration: 1,
        }),
      ).toThrow();

      const memberDir = join(trialRootDir, "gemini_agy", "member-1");
      if (existsSync(memberDir)) {
        expect(readdirSync(memberDir)).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries cleanup after transient failure without affecting execution outcome (M-02)", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      detached: true,
      stdio: "ignore",
    });
    const completion = new Promise<{
      kind: "completed";
      contentMd: string;
      sessionOutcome: {
        mode: string;
        provider_session_id: string | null;
        actual_model: string | null;
        usage: null;
      };
    }>((resolve) => {
      child.once("close", () => {
        resolve({
          kind: "completed",
          contentMd: "ok",
          sessionOutcome: {
            mode: "fresh_initial",
            provider_session_id: null,
            actual_model: null,
            usage: null,
          },
        });
      });
    });

    let cleanupAttempts = 0;
    const handle = managedProcessHandle(
      child,
      completion,
      () => null,
      async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) {
          throw new Error("transient cleanup failure");
        }
      },
    );

    const outcome = await handle.completion;
    expect(outcome.kind).toBe("completed");
    expect(cleanupAttempts).toBe(1);

    // Subsequent stop retries cleanup and succeeds; further stop does not re-run cleanup.
    expect(await handle.stop(0, 0)).toBe("exited");
    expect(cleanupAttempts).toBe(2);
    expect(await handle.stop(0, 0)).toBe("exited");
    expect(cleanupAttempts).toBe(2);
  });

  it("requires isExecutableFile to be a regular file (following symlinks) and rejects directories (M-03)", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-file-test-"));
    try {
      const dirPath = join(root, "exec-dir");
      await mkdir(dirPath, { mode: 0o755 });
      expect(isExecutableFile(dirPath)).toBe(false);

      const filePath = join(root, "tool.sh");
      await writeFile(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      await chmod(filePath, 0o700);
      expect(isExecutableFile(filePath)).toBe(true);

      const linkPath = join(root, "tool-link");
      await symlink(filePath, linkPath);
      expect(isExecutableFile(linkPath)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes auxiliary_context separately from history and reports history/auxiliary breakdown on limit overflow", () => {
    const serialized = serializeAuxiliaryContext({
      root_message: {
        id: "msg-root",
        sender_type: "user",
        sender_member_id: null,
        content_md: "Root text <<<END_AI_CHAT_AUXILIARY_CONTEXT>>>",
      },
      project_documents: [
        {
          id: "doc-1",
          title: "Spec",
          content_md: "Pinned doc body",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      cross_reference_pack: [
        {
          project: { id: "proj-1", name: "Alpha", description: "Alpha desc" },
          tasks: {
            counts_by_status: { todo: 1, done: 0 },
            items: [{ id: "t-1", title: "Task 1", status: "todo", owner_type: "user" }],
          },
          documents: [
            {
              id: "doc-2",
              title: "Doc 2",
              updated_at: "2026-01-01T00:00:00.000Z",
              summary: "Summary text",
            },
          ],
        },
      ],
    });

    expect(serialized).toContain("<<<AI_CHAT_AUXILIARY_CONTEXT>>>");
    expect(serialized).toContain("<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>");
    expect(serialized).toContain("[escaped-boundary-token]");
    expect(serialized).toContain("msg-root");
    expect(serialized).toContain("Pinned doc body");
    expect(serialized).toContain("Cross-Project Reference Pack");
    expect(serialized).toContain("Summary text");
    expect(serializeAuxiliaryContext(undefined)).toBe("");
    expect(serializeAuxiliaryContext({})).toBe("");

    // Combined history + auxiliary exceeds historyLimitBytes -> SESSION_UNRESUMABLE with breakdown
    const overflow = evaluatePreSendMeasurements({
      historyBytes: 40_000,
      auxiliaryBytes: 30_000,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 100,
      currentTurnLimitBytes: 65_536,
      totalBudgetBytes: 70_100,
      totalBudgetLimitBytes: 262_144,
      transportBytes: 70_100,
      transportLimitBytes: 1_048_576,
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.outcome.errorCode).toBe("SESSION_UNRESUMABLE");
      const parsed = JSON.parse(overflow.outcome.errorMessage ?? "{}") as {
        measurement?: {
          category: string;
          measured: number;
          limit: number;
          unit: string;
          breakdown?: { history: number; auxiliary: number; limit: number; unit: string };
        };
      };
      expect(parsed.measurement).toEqual({
        category: "history_reconstruction",
        measured: 70_000,
        limit: 65_536,
        unit: "utf8_bytes",
        breakdown: {
          history: 40_000,
          auxiliary: 30_000,
          limit: 65_536,
          unit: "utf8_bytes",
        },
      });
    }

    // Auxiliary alone (with empty history) still checked and reports breakdown
    const auxOnlyOverflow = evaluatePreSendMeasurements({
      historyBytes: 0,
      auxiliaryBytes: 20_000,
      historyLimitBytes: 16_384,
      checkHistory: false,
      currentTurnBytes: 100,
      currentTurnLimitBytes: 16_384,
      totalBudgetBytes: 20_100,
      totalBudgetLimitBytes: 65_536,
      transportBytes: 20_100,
      transportLimitBytes: 65_536,
      unit: "input_tokens",
    });
    expect(auxOnlyOverflow.ok).toBe(false);
    if (!auxOnlyOverflow.ok) {
      expect(auxOnlyOverflow.outcome.errorCode).toBe("SESSION_UNRESUMABLE");
      const parsed = JSON.parse(auxOnlyOverflow.outcome.errorMessage ?? "{}") as {
        measurement?: {
          breakdown?: { history: number; auxiliary: number; limit: number; unit: string };
        };
      };
      expect(parsed.measurement?.breakdown).toEqual({
        history: 0,
        auxiliary: 20_000,
        limit: 16_384,
        unit: "input_tokens",
      });
    }
  });

  it("renders one Project Lessons block with index rows and separately included bodies", () => {
    const lessons = {
      index: [
        { id: "L2", revision: 1, title: "公開", category: "手順", topic: "release", summary: null },
        {
          id: "L1",
          revision: 2,
          title: "照合",
          category: "確認",
          topic: "checks",
          summary: "件数を見る",
        },
      ],
      auto: [{ id: "L1", revision: 2, title: "照合", content_md: "記録の件数を比較する。" }],
    };
    expect(serializeAuxiliaryContext({ lessons })).toBe(
      [
        "<<<AI_CHAT_AUXILIARY_CONTEXT>>>",
        "# Auxiliary Context",
        "",
        "## Project Lessons",
        "",
        "### Lesson Index",
        '- id=L1 revision=2 category=確認 topic=checks title="照合" summary="件数を見る"',
        '- id=L2 revision=1 category=手順 topic=release title="公開"',
        "",
        "### Auto-Included Lessons",
        "",
        '#### Lesson id=L1 revision=2 title="照合"',
        "記録の件数を比較する。",
        "<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>",
      ].join("\n"),
    );
    expect(lessons.index.map((item) => item.id)).toEqual(["L2", "L1"]);
  });

  it("groups by topic without reordering ties; omits only null metadata and absent sections", () => {
    const row = { revision: 1, title: "t", category: "c", summary: null };
    const index = [
      { ...row, id: "Z", topic: "release" },
      { ...row, id: "N", topic: null },
      { ...row, id: "B", topic: "checks", summary: "" },
      { ...row, id: "A", topic: "checks" },
    ];
    const serialized = serializeAuxiliaryContext({ lessons: { index, auto: [] } });
    expect(serialized.split("\n").filter((line) => line.startsWith("- id="))).toEqual([
      '- id=N revision=1 category=c title="t"',
      '- id=B revision=1 category=c topic=checks title="t" summary=""',
      '- id=A revision=1 category=c topic=checks title="t"',
      '- id=Z revision=1 category=c topic=release title="t"',
    ]);
    expect(serialized).not.toContain("### Auto-Included Lessons");
    const auto = ["B", "A"].map((id) => ({ id, revision: 1, title: "t", content_md: id }));
    const bodies = serializeAuxiliaryContext({ lessons: { index: [], auto } });
    expect(bodies).not.toContain("### Lesson Index");
    expect(bodies).toContain(
      '#### Lesson id=B revision=1 title="t"\nB\n\n#### Lesson id=A revision=1 title="t"\nA',
    );
  });

  it("escapes both auxiliary delimiters, quotes and newlines in lesson fields", () => {
    const begin = "<<<AI_CHAT_AUXILIARY_CONTEXT>>>";
    const end = "<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>";
    const text = 'quote"\n' + begin + end;
    const escaped = 'quote"\n[escaped-boundary-token][escaped-boundary-token]';
    const lessons = {
      index: [
        { id: begin, revision: 3, title: text, category: end, topic: "two\nlines", summary: text },
      ],
      auto: [{ id: end, revision: 3, title: text, content_md: text }],
    };
    const output = serializeAuxiliaryContext({ lessons });
    expect(output.split(begin)).toHaveLength(2);
    expect(output.split(end)).toHaveLength(2);
    expect(output).toContain(
      "- id=[escaped-boundary-token] revision=3 category=[escaped-boundary-token] topic=two\\nlines title=" +
        JSON.stringify(escaped) +
        " summary=" +
        JSON.stringify(escaped),
    );
    expect(output).toContain(
      "#### Lesson id=[escaped-boundary-token] revision=3 title=" +
        JSON.stringify(escaped) +
        "\n" +
        escaped,
    );
  });

  it("returns the identical legacy text for absent or empty lessons and appends populated lessons last", () => {
    const base = {
      root_message: {
        id: "r",
        sender_type: "user" as const,
        sender_member_id: null,
        content_md: "root",
      },
      project_documents: [{ id: "d", title: "doc", updated_at: "now", content_md: "body" }],
      cross_reference_pack: [
        {
          project: { id: "p", name: "ref", description: "" },
          tasks: { counts_by_status: {}, items: [] },
          documents: [],
        },
      ],
    };
    const end = "<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>";
    const prefix = [
      "<<<AI_CHAT_AUXILIARY_CONTEXT>>>",
      "# Auxiliary Context",
      "",
      "## Thread Root Message (id=r speaker=user)",
      "root",
      "",
      "## Project Reference Documents",
      "",
      '### Document id=d title="doc" updated_at=now',
      "body",
      "",
      "## Cross-Project Reference Pack",
      "",
      '### Project id=p name="ref"',
      "Tasks counts: {}",
    ].join("\n");
    const empty = { index: [], auto: [] };
    expect(serializeAuxiliaryContext({ lessons: empty })).toBe("");
    expect(serializeAuxiliaryContext(base)).toBe(prefix + "\n" + end);
    expect(serializeAuxiliaryContext({ ...base, lessons: empty })).toBe(prefix + "\n" + end);
    const auto = [{ id: "L", revision: 1, title: "t", content_md: "b" }];
    expect(serializeAuxiliaryContext({ ...base, lessons: { index: [], auto } })).toBe(
      prefix +
        '\n\n## Project Lessons\n\n### Auto-Included Lessons\n\n#### Lesson id=L revision=1 title="t"\nb\n' +
        end,
    );
  });

  it("L-01 & L-02: always generates breakdown even when auxiliary is 0, and escapes doc title and project name", () => {
    // L-01: auxiliary === 0 でも breakdown が生成され、outcome.limitBreakdown にも載る
    const historyOnlyOverflow = evaluatePreSendMeasurements({
      historyBytes: 70_000,
      auxiliaryBytes: 0,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 100,
      currentTurnLimitBytes: 65_536,
      totalBudgetBytes: 70_100,
      totalBudgetLimitBytes: 262_144,
      transportBytes: 70_100,
      transportLimitBytes: 1_048_576,
    });
    expect(historyOnlyOverflow.ok).toBe(false);
    if (!historyOnlyOverflow.ok) {
      expect(historyOnlyOverflow.outcome.errorCode).toBe("SESSION_UNRESUMABLE");
      const expectedBreakdown = {
        history: 70_000,
        auxiliary: 0,
        limit: 65_536,
        unit: "utf8_bytes",
      };
      expect(historyOnlyOverflow.outcome.limitBreakdown).toEqual(expectedBreakdown);
      const parsed = JSON.parse(historyOnlyOverflow.outcome.errorMessage ?? "{}") as {
        measurement?: { breakdown?: unknown };
      };
      expect(parsed.measurement?.breakdown).toEqual(expectedBreakdown);
    }

    // L-02: 自動参照文書のタイトルと横断パックのプロジェクト名にも escapeAux が適用される
    const endToken = "<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>";
    const startToken = "<<<AI_CHAT_AUXILIARY_CONTEXT>>>";
    const serialized = serializeAuxiliaryContext({
      project_documents: [
        {
          id: "doc-esc",
          title: `Doc ${endToken} title`,
          content_md: "body",
          updated_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      cross_reference_pack: [
        {
          project: {
            id: "proj-esc",
            name: `Proj ${startToken} ${endToken} name`,
            description: "desc",
          },
          tasks: { counts_by_status: {}, items: [] },
          documents: [],
        },
      ],
    });
    // 外枠の開始・終了トークンは1回ずつだけ出現し、タイトル・プロジェクト名内のトークンはエスケープされる
    expect(serialized.split(startToken)).toHaveLength(2);
    expect(serialized.split(endToken)).toHaveLength(2);
    expect(serialized).toContain('title="Doc [escaped-boundary-token] title"');
    expect(serialized).toContain(
      'name="Proj [escaped-boundary-token] [escaped-boundary-token] name"',
    );
  });

  it("caps serialized history by dropping whole oldest entries and keeps the newest one", () => {
    const entries = [
      historyEntry("m1", 1, "a".repeat(400)),
      historyEntry("m2", 2, "b".repeat(400)),
      historyEntry("m3", 3, "c".repeat(400)),
    ];

    // Without a cap the output is unchanged.
    expect(serializeStructuredHistory(entries)).toBe(
      serializeStructuredHistory(entries, 1_000_000),
    );

    const full = serializeStructuredHistory(entries);
    const capped = serializeStructuredHistory(entries, utf8ByteLength(full) - 1);
    expect(utf8ByteLength(capped)).toBeLessThanOrEqual(utf8ByteLength(full) - 1);
    expect(capped).toContain("[older history omitted: 1 entries]");
    expect(capped).not.toContain("a".repeat(400));
    expect(capped).toContain("b".repeat(400));
    expect(capped).toContain("c".repeat(400));

    const tighter = serializeStructuredHistory(entries, 1_000);
    expect(utf8ByteLength(tighter)).toBeLessThanOrEqual(1_000);
    expect(tighter).toContain("[older history omitted: 2 entries]");
    expect(tighter).not.toContain("b".repeat(400));
    expect(tighter).toContain("c".repeat(400));
    expect(
      tighter.startsWith("# Confirmed Conversation History\n[older history omitted: 2 entries]\n"),
    ).toBe(true);
  });

  it("returns a single oversize newest entry whole even when the cap is exceeded", () => {
    const entries = [historyEntry("m1", 1, "small"), historyEntry("m2", 2, "x".repeat(2_000))];
    const capped = serializeStructuredHistory(entries, 100);
    expect(capped).toContain("[older history omitted: 1 entries]");
    expect(capped).toContain("x".repeat(2_000));
    expect(capped).not.toContain("small");

    // The newest entry is the only entry: it is returned whole, never dropped.
    const only = [historyEntry("m1", 1, "x".repeat(2_000))];
    expect(serializeStructuredHistory(only, 100)).toBe(serializeStructuredHistory(only));
  });

  it("analyzes session history delta append with interleaved other-member entries", () => {
    const prior = [
      historyEntry("c1", 1, "creation prompt"),
      historyEntry("c2", 2, "creation reply"),
      historyEntry("own-1", 3, "own request 1", "user", null),
      historyEntry("own-1-reply", 4, "own reply 1", "ai_member", "member-1"),
      historyEntry("other", 5, "other member request", "user", null),
      historyEntry("other-reply", 6, "other member reply", "ai_member", "member-2"),
      historyEntry("own-2", 7, "own request 2", "user", null),
      historyEntry("own-2-reply", 8, "own reply 2", "ai_member", "member-1"),
    ];
    const analysis = analyzeSessionHistory(
      {
        creationPriorIds: ["c1", "c2"],
        absorbed: [
          { messageId: "own-1", responseMd: "own reply 1" },
          { messageId: "own-2", responseMd: "own reply 2" },
        ],
        memberId: "member-1",
        appendedIds: [],
      },
      prior,
    );
    expect(analysis.ok).toBe(true);
    if (analysis.ok) {
      expect(analysis.delta.map((entry) => entry.id)).toEqual(["other", "other-reply"]);
    }
  });

  it("rejects reuse when an absorbed reply body differs or an absorbed request is missing", () => {
    const prior = [
      historyEntry("c1", 1, "creation prompt"),
      historyEntry("own-1", 2, "own request 1", "user", null),
      historyEntry("own-1-reply", 3, "edited reply", "ai_member", "member-1"),
    ];
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [{ messageId: "own-1", responseMd: "own reply 1" }],
          memberId: "member-1",
          appendedIds: [],
        },
        prior,
      ).ok,
    ).toBe(false);

    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [
            { messageId: "own-1", responseMd: "own reply 1" },
            { messageId: "own-missing", responseMd: "own reply 2" },
          ],
          memberId: "member-1",
          appendedIds: [],
        },
        [historyEntry("c1", 1, "creation prompt"), historyEntry("other", 2, "other")],
      ).ok,
    ).toBe(false);
  });

  it("rejects reuse when appended ids appear in a different order than recorded", () => {
    // 記録は ["other", "other-reply"] だが prior は逆順（provider 側の時系列と食い違う）。
    const swapped = [
      historyEntry("c1", 1, "creation prompt"),
      historyEntry("other-reply", 2, "other member reply", "ai_member", "member-2"),
      historyEntry("other", 3, "other member request"),
    ];
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: ["other", "other-reply"],
        },
        swapped,
      ).ok,
    ).toBe(false);

    // 記録より後ろの追記済み id が先に現れる場合も順序破壊として拒否する。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: ["other", "other-reply"],
        },
        [
          historyEntry("c1", 1, "creation prompt"),
          historyEntry("other-reply", 2, "other member reply", "ai_member", "member-2"),
          historyEntry("other", 3, "other member request"),
          historyEntry("later", 4, "another member request"),
        ],
      ).ok,
    ).toBe(false);

    // 消費済みの追記済み id が再出現する場合も拒否する（重複は記録に無い）。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: ["other", "other-reply"],
        },
        [
          historyEntry("c1", 1, "creation prompt"),
          historyEntry("other", 2, "other member request"),
          historyEntry("other-reply", 3, "other member reply", "ai_member", "member-2"),
          historyEntry("other", 4, "other member request again"),
        ],
      ).ok,
    ).toBe(false);
  });

  it("requires appended ids to be present in order and consumes them without re-delta", () => {
    const prior = [
      historyEntry("c1", 1, "creation prompt"),
      historyEntry("other", 2, "other member request"),
      historyEntry("other-reply", 3, "other member reply", "ai_member", "member-2"),
      historyEntry("later", 4, "another member request"),
    ];
    const reused = analyzeSessionHistory(
      {
        creationPriorIds: ["c1"],
        absorbed: [],
        memberId: "member-1",
        appendedIds: ["other", "other-reply"],
      },
      prior,
    );
    expect(reused.ok).toBe(true);
    if (reused.ok) {
      expect(reused.delta.map((entry) => entry.id)).toEqual(["later"]);
    }

    // An appended id that is no longer in prior invalidates the session.
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: ["other", "other-reply", "vanished"],
        },
        prior,
      ).ok,
    ).toBe(false);

    // A creation prior that no longer matches invalidates the session.
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["c1", "c2"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: [],
        },
        prior,
      ).ok,
    ).toBe(false);
  });

  it("locates the creation block and re-sends the entries dropped from it at creation", () => {
    const prior = [
      historyEntry("omitted", 1, "dropped at creation"),
      historyEntry("inc1", 2, "creation prompt"),
      historyEntry("inc2", 3, "creation reply"),
      historyEntry("own-1", 4, "own request 1", "user", null),
      historyEntry("own-1-reply", 5, "own reply 1", "ai_member", "member-1"),
      historyEntry("new-entry", 6, "another member request"),
    ];
    const analysis = analyzeSessionHistory(
      {
        creationPriorIds: ["inc1", "inc2"],
        absorbed: [{ messageId: "own-1", responseMd: "own reply 1" }],
        memberId: "member-1",
        appendedIds: [],
      },
      prior,
    );
    expect(analysis.ok).toBe(true);
    if (analysis.ok) {
      // 作成時に上限で落ちた entry は未送信なので、新しい entry より先に送り直す。
      expect(analysis.delta.map((entry) => entry.id)).toEqual(["omitted", "new-entry"]);
    }
  });

  it("consumes an entry dropped at creation once a later turn appended it", () => {
    const prior = [
      historyEntry("omitted", 1, "dropped at creation"),
      historyEntry("inc1", 2, "creation prompt"),
      historyEntry("inc2", 3, "creation reply"),
      historyEntry("own-1", 4, "own request 1", "user", null),
      historyEntry("own-1-reply", 5, "own reply 1", "ai_member", "member-1"),
      historyEntry("new-entry", 6, "another member request"),
    ];
    const analysis = analyzeSessionHistory(
      {
        creationPriorIds: ["inc1", "inc2"],
        absorbed: [{ messageId: "own-1", responseMd: "own reply 1" }],
        memberId: "member-1",
        appendedIds: ["omitted"],
      },
      prior,
    );
    expect(analysis.ok).toBe(true);
    if (analysis.ok) {
      expect(analysis.delta.map((entry) => entry.id)).toEqual(["new-entry"]);
    }

    // ブロック前の entry も追記済みの記録順（共有ポインタ）で消費しなければならない。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["inc1", "inc2"],
          absorbed: [{ messageId: "own-1", responseMd: "own reply 1" }],
          memberId: "member-1",
          appendedIds: ["new-entry", "omitted"],
        },
        prior,
      ).ok,
    ).toBe(false);
  });

  it("rejects reuse when the creation block is absent from prior or not contiguous", () => {
    const prior = [
      historyEntry("inc1", 1, "creation prompt"),
      historyEntry("other", 2, "other member request"),
      historyEntry("inc2", 3, "creation reply"),
    ];
    // creationPriorIds[0] が prior に無い。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["gone", "inc2"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: [],
        },
        prior,
      ).ok,
    ).toBe(false);
    // 先頭は見つかるがブロックが連続していない。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["inc1", "inc2"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: [],
        },
        prior,
      ).ok,
    ).toBe(false);
    // ブロックが prior の末尾を越える。
    expect(
      analyzeSessionHistory(
        {
          creationPriorIds: ["inc2", "inc3"],
          absorbed: [],
          memberId: "member-1",
          appendedIds: [],
        },
        [historyEntry("inc1", 1, "creation prompt"), historyEntry("inc2", 2, "creation reply")],
      ).ok,
    ).toBe(false);
  });

  it("merges appended ids in canonical history order", () => {
    const prior = [
      historyEntry("prior", 1, "creation prompt"),
      historyEntry("ext1", 2, "other member question"),
      historyEntry("ext2", 3, "other member answer"),
    ];
    // 送信順（ext2 → ext1）でも正本の履歴順に並べ直す。
    expect(
      mergeAppendedIds(["ext2"], [historyEntry("ext1", 2, "other member question")], prior),
    ).toEqual(["ext1", "ext2"]);
    expect(
      mergeAppendedIds(
        [],
        [
          historyEntry("ext2", 3, "other member answer"),
          historyEntry("ext1", 2, "other member question"),
        ],
        prior,
      ),
    ).toEqual(["ext1", "ext2"]);
    // prior に現れない id は記録順のまま末尾に置く。
    expect(
      mergeAppendedIds(["gone"], [historyEntry("ext2", 3, "other member answer")], prior),
    ).toEqual(["ext2", "gone"]);
    // 既存と今回分は和集合として 1 度だけ記録する。
    expect(
      mergeAppendedIds(["ext1"], [historyEntry("ext1", 2, "other member question")], prior),
    ).toEqual(["ext1"]);
  });
});
