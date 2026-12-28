import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { extendHistoryFingerprint } from "@ai-chat-app/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionHandle, ExecutionInput, ProgressEvent } from "./adapter";
import { GeminiAgyAdapter, type GeminiAgyAdapterOptions } from "./adapter-gemini";
import { AcpHost, GeminiAcpAdapter, reapAcpHost } from "./adapter-gemini-acp";
import * as acpRuntime from "./adapter-runtime";
import {
  serializeAuxiliaryContext,
  serializeCurrentTurn,
  serializeSelectedDocuments,
  serializeStructuredHistory,
  utf8ByteLength,
} from "./adapter-runtime";
import { ChildrenRegistry } from "./children";
import { loadConfig } from "./config";
import { JobExecutor, trackExecutionChild } from "./executor";
import { createDefaultAdapters } from "./runner";
import { SlotManager } from "./slots";
import { type HistoryEntry, WorkerApi } from "./worker-api";

const fake = String.raw`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const scenario = process.env.FAKE_ACP_SCENARIO;
const log = (msg) => fs.appendFileSync(path.join(process.env.HOME, "calls"), JSON.stringify(msg) + "\n");
const argv = process.argv.slice(2);
if (!argv.includes("acp")) {
  log({ method: "print", argv, pid: process.pid });
  if (!argv.includes("--print")) process.exit(1);
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "printed" } }));
  process.exit(0);
}
log({ method: "spawn", argv, pid: process.pid, cwd: process.cwd() });
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let count = 0, pending, sessionId;
let model = "default", effort = "low";
const finish = (stopReason = "end_turn") => send({ id: pending, result: {
  stopReason, usage: { inputTokens: 11, outputTokens: 4, thoughtTokens: 0, totalTokens: 15,
    ...(scenario === "cache_hit" ? { cachedReadTokens: 7 } :
      scenario === "cache_zero" ? { cachedReadTokens: 0 } : {})
  }
} });
function chunk(text) {
  send({ method: "session/update", params: { sessionId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text }
  } } });
}
function thought(text) {
  send({ method: "session/update", params: { sessionId, update: {
    sessionUpdate: "agent_thought_chunk", content: { type: "text", text }
  } } });
}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { method, params, id } = msg;
  const ok = (result) => send({ id, result });
  const fail = () => send({ id, error: { code: -32000, message: "PRIVATE_PROVIDER_TEXT" } });
  if (method === "initialize") return ok({ protocolVersion: 1 });
  if (method === "session/new") return ok({ sessionId: "s-" + process.pid + "-" + (++count) });
  if (method === "session/resume") return scenario === "no_resume" ? fail() : ok({});
  if (method === "session/close") return ok({});
  if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value;
    if (params.configId === "thought_level") effort = params.value;
    const levels = scenario === "mismatch" ? ["low"] : ["low", "high"];
    return ok({ configOptions: [
      ...(scenario === "missing_model_on_effort" && params.configId === "thought_level" ? [] : [{
        id: "model", currentValue: model,
        ...(scenario === "missing_model_options" ? {} : { options: [{ value: model }] })
      }]),
      { id: "thought_level", currentValue: effort,
        ...(scenario === "missing_effort_options" ? {} : { options: levels.map(value => ({ value })) }) }
    ] });
  }
  if (method === "session/cancel") {
    if (scenario === "exit_without_terminal") process.exit(0);
    if (scenario === "lost_on_cancel") {
      process.on("SIGTERM", () => {}); setInterval(() => {}, 500);
      process.stdout.end(); return;
    }
    if (scenario.startsWith("slow_reply")) return;
    if (scenario === "cancel_replies_end_turn") {
      // stop() の cancel を契機に、猶予内に端末応答が届く競合を再現する。
      // prompt 時刻基準のタイマーだと並列負荷で子プロセスのスケジューリングが
      // 遅れて前提が崩れるため、cancel 到着時刻にアンカーし、遅延も置かない
      // （往復の実時間だけで競合させる）。
      setTimeout(() => { chunk("late"); finish("end_turn"); }, 0);
      return;
    }
    if (scenario !== "silent") finish("cancelled");
    return;
  }
  if (id === "permission" && !method) {
    if (msg.result?.outcome?.outcome !== "cancelled") process.exit(2);
    chunk("allowed to continue");
    return finish();
  }
  if (method !== "session/prompt") return;
  pending = id;
  sessionId = params.sessionId;
  if (scenario === "permission") {
    return send({ id: "permission", method: "session/request_permission", params: { sessionId } });
  }
  if (scenario === "die" && params.prompt.at(-1).text.includes("crash-now")) process.exit(3);
  if (scenario === "silent" || scenario === "timeout") return;
  if (scenario === "cancel_replies_end_turn") return;
  const slowReply = /^slow_reply(?:_(\d+))?$/.exec(scenario);
  if (slowReply) {
    // 端末応答を指定ミリ秒後（既定 30ms）に返す。無音閾値より後、ポーリングの
    // スライス（50ms）より前のどこかで届く。
    setTimeout(() => { chunk("late"); finish(); }, Number(slowReply[1] ?? 30));
    return;
  }
  if (scenario === "drip") {
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      chunk("d" + n);
      if (n >= 6) { clearInterval(timer); finish(); }
    }, 120);
    return;
  }
  if (scenario === "rpc") return fail();
  if (scenario === "missing_method") return send({ id, error: { code: -32601, message: "missing" } });
  if (scenario === "malformed") return send({ id, result: null });
  if (scenario === "empty") return finish();
  if (scenario === "thoughts") {
    thought("まず前提を\n確認する");
    thought("次に手順を考える");
  }
  chunk("答え");
  if (["hold", "lost_on_cancel", "exit_without_terminal"].includes(scenario)) return;
  if (scenario === "partial") return fail();
  if (scenario === "refusal") return finish("refusal");
  chunk("\n");
  finish();
});
`;

let root: string;
let home: string;
let bin: string;
const adapters: GeminiAcpAdapter[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gemini-acp-"));
  home = join(root, "home");
  bin = join(root, "agy");
  await mkdir(home);
  await writeFile(bin, fake, { mode: 0o700 });
});

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.shutdown()));
  await rm(root, { recursive: true, force: true });
});

function adapter(scenario = "normal", options: Partial<GeminiAgyAdapterOptions> = {}) {
  const instance = new GeminiAcpAdapter({
    binaryPath: bin,
    providerHome: home,
    trialRootDir: join(root, "trials"),
    timeoutMs: 4_000,
    envExtras: [{ key: "FAKE_ACP_SCENARIO", value: scenario, reason: "test", source: "test" }],
    ...options,
  });
  adapters.push(instance);
  return instance;
}

function entry(id: string, seq: number, content = id, member: string | null = null): HistoryEntry {
  return {
    id,
    turn_seq: seq,
    server_seq: seq,
    content_md: content,
    sender_type: member ? "ai_member" : "user",
    sender_member_id: member,
  };
}

function input(second = false): ExecutionInput {
  const id = second ? "j2" : "j1";
  const history = [entry("prior", 1), entry("m1", 2)];
  if (second) history.push(entry("a1", 3, "答え\n", "member"), entry("m2", 4));
  return {
    jobId: id,
    providerId: "gemini_agy",
    claim: {
      job: {
        id,
        conversation_id: "c",
        message_id: second ? "m2" : "m1",
        provider_id: "gemini_agy",
        provider_key: "gemini_agy",
        target_member_id: "member",
        job_type: "chat_reply",
        retry_policy: "at_least_once",
        effective_model: "gemini-4-neon",
        effective_effort: "high",
        effective_custom_prompt: "member instructions",
        effective_config_hash: "hash",
        turn_seq: second ? 4 : 2,
      },
      lease_token: "lease",
      attempt_generation: 1,
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      session_plan: {
        mode: "fresh_with_history",
        provider_session_id: null,
        execution_session_id: null,
      },
      confirmed_history: history,
    },
  };
}

type Call = {
  method?: string;
  id?: string | number;
  pid?: number;
  params?: { cwd?: string; prompt?: unknown[] };
};

function calls(method?: string): Call[] {
  const path = join(home, "calls");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line): Call => JSON.parse(line))
    .filter((call) => !method || call.method === method);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("GeminiAcpAdapter", () => {
  it.each([
    ["continue", "continued", null],
    ["restart", "resumed", null],
    ["rotate", "fresh", "not_reusable"],
    ["different_history", "fresh", "history_mismatch"],
    ["refuse_resume", "fresh", "resume_failed"],
  ] as const)(
    "observes actual start after %s without changing selection",
    async (scenario, form, reason) => {
      const a = adapter();
      expect(await a.start(input()).completion).toMatchObject({
        kind: "completed",
        sessionOutcome: {
          mode: "fresh_with_history",
          adapter_start_form: "fresh",
          adapter_start_reason: "no_record",
        },
      });
      const next = input(true);
      let worker = a;
      if (scenario === "different_history") next.claim.confirmed_history[0] = entry("changed", 1);
      if (scenario === "rotate") next.claim.job.effective_custom_prompt = null;
      if (scenario === "restart" || scenario === "refuse_resume") {
        await a.shutdown();
        worker = adapter(scenario === "restart" ? "normal" : "no_resume");
      }
      const result = await worker.start(next).completion;
      expect(result).toMatchObject({
        kind: "completed",
        sessionOutcome: {
          mode: form === "fresh" ? "fresh_with_history" : "reuse_provider_session",
          adapter_start_form: form,
          ...(reason === null ? {} : { adapter_start_reason: reason }),
        },
      });
      if (reason === null) expect(result).not.toHaveProperty("sessionOutcome.adapter_start_reason");
      if (scenario === "restart") {
        expect(calls("session/resume")).toHaveLength(1);
        expect(calls("session/set_config_option")).toHaveLength(4);
      }
    },
  );

  it.each([
    ["cache_hit", 7],
    ["cache_zero", 0],
    ["normal", null],
  ] as const)("distinguishes cached reads from missing usage in %s", async (scenario, cached) => {
    const outcome = await adapter(scenario).start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "completed",
      sessionOutcome: { usage: { input_tokens: 11 } },
    });
    if (cached === null) expect(outcome).not.toHaveProperty("sessionOutcome.usage.cached_tokens");
    else expect(outcome).toHaveProperty("sessionOutcome.usage.cached_tokens", cached);
  });

  it("sends resources once and reuses only an exact confirmed continuation", async () => {
    const a = adapter("normal", { documents: [{ id: "doc", displayName: "d", contentMd: "ref" }] });
    const first = input();
    first.claim.auxiliary_context = { root_message: entry("root", 0) };
    const handle = a.start(first);
    expect(handle.pid).toBeUndefined();
    expect(handle.pgid).toBeUndefined();
    expect(await handle.completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
      sessionOutcome: {
        mode: "fresh_with_history",
        actual_model: "gemini-4-neon",
        usage: { input_tokens: 11, output_tokens: 4, thinking_tokens: 0, total_tokens: 15 },
      },
    });
    expect(await a.start(input(true)).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("spawn")).toMatchObject([{ argv: ["acp"] }]);
    expect(calls("session/new")).toHaveLength(1);
    expect(calls("session/set_config_option")).toHaveLength(2);
    const prompts = calls("session/prompt");
    expect(prompts[0]?.params?.prompt).toMatchObject([
      { type: "resource", resource: { uri: "context://history.md" } },
      { type: "resource", resource: { uri: "context://auxiliary.md" } },
      { type: "resource", resource: { uri: "context://documents.md" } },
      { type: "text" },
    ]);
    expect(prompts[1]?.params?.prompt).toEqual([
      { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
    ]);
    for (const file of ["acp-host.json", "acp-sessions.json"]) {
      expect(statSync(join(home, file)).mode & 0o777).toBe(0o600);
    }
  });

  it("forwards thought chunks to onProgress with newlines collapsed, and prepends the Japanese-thinking instruction to the sent turn text only", async () => {
    const a = adapter("thoughts");
    const events: ProgressEvent[] = [];
    const withProgress: ExecutionInput = {
      ...input(),
      onProgress: (event) => events.push(event),
    };
    await expect(a.start(withProgress).completion).resolves.toMatchObject({ kind: "completed" });
    expect(events).toEqual([
      { kind: "public_summary", text: "まず前提を 確認する", stepKind: "thought" },
      { kind: "public_summary", text: "次に手順を考える", stepKind: "thought" },
    ]);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(1);
    const parts = (prompts[0]?.params?.prompt ?? []) as { type: string; text?: string }[];
    const lastText = parts.at(-1)?.text ?? "";
    expect(
      lastText.startsWith(
        "思考過程（考えている内容）も、必ず日本語で考えて、日本語で出力してください。英語で考えないでください。\n\n",
      ),
    ).toBe(true);
    // 指示は履歴リソースには入らない。
    for (const part of parts.slice(0, -1)) {
      expect(JSON.stringify(part)).not.toContain("英語で考えないでください");
    }
  });

  it("does not prepend the Japanese-thinking instruction when onProgress is absent", async () => {
    const a = adapter("thoughts");
    await expect(a.start(input()).completion).resolves.toMatchObject({ kind: "completed" });
    const prompts = calls("session/prompt");
    const parts = (prompts[0]?.params?.prompt ?? []) as { type: string; text?: string }[];
    expect(parts.at(-1)?.text ?? "").not.toContain("英語で考えないでください");
  });

  it.each(["external", "sender", "text", "prior", "prompt"])(
    "rotates on %s divergence",
    async (kind) => {
      const a = adapter();
      await a.start(input()).completion;
      const next = input(true);
      const history = next.claim.confirmed_history;
      if (kind === "external") history.splice(2, 0, entry("external", 3));
      if (kind === "sender") history[2] = entry("a1", 3, "答え\n", "other");
      if (kind === "text") history[2] = entry("a1", 3, "答え", "member");
      if (kind === "prior") history[0] = entry("changed", 1);
      if (kind === "prompt") next.claim.job.effective_custom_prompt = null;
      expect(await a.start(next).completion).toMatchObject({
        sessionOutcome: { mode: "fresh_with_history" },
      });
      expect(calls("session/new")).toHaveLength(2);
      expect(calls("session/close")).toHaveLength(1);
      if (kind === "prompt") {
        const cwd = calls("session/new")[1]?.params?.cwd;
        expect(cwd).toBeTruthy();
        expect(existsSync(join(cwd ?? "", "GEMINI.md"))).toBe(false);
      }
    },
  );

  it.each(["normal", "no_resume"])("restarts with %s resume", async (scenario) => {
    const first = adapter();
    await first.start(input()).completion;
    await first.shutdown();
    const outcome = await adapter(scenario).start(input(true)).completion;
    expect(outcome).toMatchObject({
      sessionOutcome: {
        mode: scenario === "normal" ? "reuse_provider_session" : "fresh_with_history",
      },
    });
    expect(calls("session/resume")).toHaveLength(1);
    expect(calls("session/set_config_option")).toHaveLength(4);
  });

  it("applies effort changes on reuse and skips unset effort", async () => {
    const a = adapter();
    const first = input();
    first.claim.job.effective_effort = null;
    first.claim.confirmed_history.shift();
    expect(await a.start(first).completion).toMatchObject({
      sessionOutcome: { mode: "fresh_initial", actual_model: "gemini-4-neon" },
    });
    const next = input(true);
    next.claim.confirmed_history.shift();
    expect(await a.start(next).completion).toMatchObject({
      sessionOutcome: { mode: "reuse_provider_session", actual_model: "gemini-4-neon" },
    });
    expect(calls("session/set_config_option")).toHaveLength(3);
  });

  it("evicts the oldest session when the table grows past twenty", async () => {
    const a = adapter();
    for (let i = 0; i < 21; i++) {
      const job = input();
      job.claim.job.conversation_id = `c-${i}`;
      expect((await a.start(job).completion).kind).toBe("completed");
    }
    const data = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(Object.keys(data.sessions)).toHaveLength(20);
    expect(data.sessions["c-0\nmember"]).toBeUndefined();
    expect(data.sessions["c-20\nmember"]).toBeDefined();
    await vi.waitFor(() => expect(calls("session/close")).toHaveLength(1));
  });

  it("falls back when the requested level is missing from the choices", async () => {
    expect(await adapter("mismatch").start(input()).completion).toMatchObject({
      contentMd: "printed",
    });
    expect(calls("session/prompt")).toHaveLength(0);
    expect(calls("print")).toHaveLength(1);
  });

  it("declines permission requests", async () => {
    expect(await adapter("permission").start(input()).completion).toMatchObject({
      kind: "completed",
    });
    expect(calls().find((call) => call.id === "permission")).toMatchObject({
      result: { outcome: { outcome: "cancelled" } },
    });
  });

  it("invalidates the host generation on exit without re-sending the prompt", async () => {
    const a = adapter("die");
    await a.start(input()).completion;
    const crash = input();
    crash.claim.job.conversation_id = "other";
    crash.claim.confirmed_history[1] = entry("m1", 2, "crash-now");
    expect(await a.start(crash).completion).toMatchObject({
      errorCode: "CLI_RESPONSE_INVALID",
      errorMessage: expect.stringContaining("host_exited"),
    });
    expect(await a.start(input(true)).completion).toMatchObject({
      sessionOutcome: { mode: "fresh_with_history" },
    });
    expect(calls("spawn")).toHaveLength(2);
    expect(calls("session/new")).toHaveLength(3);
    expect(calls("session/resume")).toHaveLength(0);
    expect(calls("print")).toHaveLength(0);
  });

  it.each(["timeout", "silent"])(
    "never retries a timed out prompt (%s)",
    async (scenario) => {
      const a = adapter(scenario, { timeoutMs: 80 });
      expect(await a.start(input()).completion).toMatchObject({
        errorCode: "CLI_TIMEOUT",
        outcomeUnknown: true,
        sessionDirty: true,
        errorMessage: expect.stringContaining("print_timeout"),
      });
      expect(calls("session/cancel")).toHaveLength(1);
      expect(calls("print")).toHaveLength(0);
    },
    15_000,
  );

  it("delegates other job types synchronously", async () => {
    const job = input();
    job.claim.job.job_type = "organize";
    const handle = adapter().start(job);
    expect(handle.pid).toBeGreaterThan(0);
    expect(await handle.completion).toMatchObject({ contentMd: "printed" });
    expect(calls("spawn")).toHaveLength(0);
  });

  it("cancels an active prompt and delegates concurrent starts", async () => {
    const a = adapter("hold");
    const handle = a.start(input());
    await vi.waitFor(() => expect(handle.partialContent()).toBe("答え"), { timeout: 2_000 });
    expect(await a.start(input(true)).completion).toMatchObject({ contentMd: "printed" });
    expect(await handle.stop(1_000, 1_000)).toBe("exited");
    expect(await handle.completion).toMatchObject({ errorCode: "EXECUTION_STOPPED" });
    expect(calls("session/prompt")).toHaveLength(1);
  });

  it.each(["rpc", "partial", "malformed"])(
    "does not replay an ambiguous sent prompt: %s",
    async (scenario) => {
      const outcome = await adapter(scenario).start(input()).completion;
      expect(outcome).toMatchObject({
        kind: "failed",
        errorCode: "CLI_RESPONSE_INVALID",
        outcomeUnknown: true,
        partialContentMd: scenario === "partial" ? "答え" : null,
      });
      expect(JSON.stringify(outcome)).not.toContain("PRIVATE_PROVIDER_TEXT");
      expect(calls("session/prompt")).toHaveLength(1);
      expect(calls("print")).toHaveLength(0);
    },
  );

  it("delegates exactly once on an explicit method-not-found before any chunk", async () => {
    expect(await adapter("missing_method").start(input()).completion).toMatchObject({
      contentMd: "printed",
    });
    expect(calls("session/prompt")).toHaveLength(1);
    expect(calls("print")).toHaveLength(1);
  });

  it("announces the actual late print pid and pgid, never the shared ACP host", async () => {
    const a = adapter("mismatch");
    const h = a.start(input());
    expect(h.pid).toBeUndefined();
    const child = vi.fn();
    h.onChildStarted?.(child);
    expect(await h.completion).toMatchObject({ contentMd: "printed" });
    const pid = calls("print")[0]?.pid;
    expect(pid).toBeGreaterThan(1);
    expect(child.mock.calls).toEqual([[pid, pid]]);
    expect(pid).not.toBe(calls("spawn")[0]?.pid);
  });

  it.each(["missing_model_options", "missing_effort_options", "missing_model_on_effort"])(
    "delegates before prompt without full config proof: %s",
    async (scenario) => {
      expect(await adapter(scenario).start(input()).completion).toMatchObject({
        contentMd: "printed",
      });
      expect(calls("session/prompt")).toHaveLength(0);
      expect(calls("print")).toHaveLength(1);
    },
  );

  it("does not confirm stop merely because stdout closed and the RPC rejected", async () => {
    const a = adapter("lost_on_cancel");
    const h = a.start(input());
    await vi.waitFor(() => expect(h.partialContent()).toBe("答え"), { timeout: 2_000 });
    expect(await h.stop(120, 20)).toBe("unconfirmed");
    expect(await h.completion).toMatchObject({ kind: "failed", outcomeUnknown: true });
    expect(h.isStopConfirmed?.()).toBe(false);
    await a.shutdown();
    expect(h.isStopConfirmed?.()).toBe(true);
  }, 15_000);

  it.each([
    ["empty", "empty_response"],
    ["refusal", "stop_reason_refusal"],
  ])("rejects %s responses", async (scenario, reason) => {
    expect(await adapter(scenario).start(input()).completion).toMatchObject({
      errorCode: "CLI_RESPONSE_INVALID",
      errorMessage: expect.stringContaining(reason),
    });
    expect(calls("print")).toHaveLength(0);
  });

  it("checks the serialized transport before sending or falling back", async () => {
    const a = adapter("normal", { limits: { transportBytes: 1 } });
    expect(await a.start(input()).completion).toMatchObject({ errorCode: "INPUT_LIMIT_EXCEEDED" });
    expect(calls("session/prompt")).toHaveLength(0);
    expect(calls("print")).toHaveLength(0);
  });

  it("reuses the session when another member's exchange is interleaved and sends only the delta", async () => {
    const a = adapter();
    expect((await a.start(input()).completion).kind).toBe("completed");
    const next = input(true);
    // [prior, m1, a1, m2] の a1 と m2 の間に他メンバーの交換を挟む。
    next.claim.confirmed_history.splice(
      3,
      0,
      entry("ext1", 5, "other member question"),
      entry("ext2", 6, "other member answer", "other"),
    );
    expect(await a.start(next).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.params?.prompt).toEqual([
      {
        type: "resource",
        resource: {
          uri: "context://history-delta.md",
          mimeType: "text/markdown",
          text: serializeStructuredHistory([
            entry("ext1", 5, "other member question"),
            entry("ext2", 6, "other member answer", "other"),
          ]),
        },
      },
      { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
    ]);
    const deltaText = (prompts[1]?.params?.prompt?.[0] as { resource?: { text?: string } })
      ?.resource?.text;
    expect(deltaText).toContain("other member question");
    expect(deltaText).toContain("other member answer");
  });

  it("does not resend already appended entries on the following turn", async () => {
    const a = adapter();
    await a.start(input()).completion;
    const second = input(true);
    second.claim.confirmed_history.splice(
      3,
      0,
      entry("ext1", 5, "other member question"),
      entry("ext2", 6, "other member answer", "other"),
    );
    expect((await a.start(second).completion).kind).toBe("completed");
    const third = input(true);
    third.claim.job.message_id = "m3";
    third.claim.job.turn_seq = 8;
    third.claim.confirmed_history = [
      entry("prior", 1),
      entry("m1", 2),
      entry("a1", 3, "答え\n", "member"),
      entry("ext1", 5, "other member question"),
      entry("ext2", 6, "other member answer", "other"),
      entry("m2", 4),
      entry("a2", 5, "答え\n", "member"),
      entry("m3", 8),
    ];
    expect(await a.start(third).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(3);
    expect(prompts[2]?.params?.prompt).toEqual([
      { type: "text", text: serializeCurrentTurn(entry("m3", 8)) },
    ]);
  });

  it("does not record a discarded session's delta on the fresh session created after a failed resume", async () => {
    const a = adapter();
    expect((await a.start(input()).completion).kind).toBe("completed");
    await a.shutdown();
    // 新しいホスト世代で session/resume が失敗すると、既存セッションは破棄され新規作成になる。
    const b = adapter("no_resume");
    const second = input(true);
    second.claim.confirmed_history.splice(
      3,
      0,
      entry("ext1", 5, "other member question"),
      entry("ext2", 6, "other member answer", "other"),
    );
    expect(await b.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    expect(calls("session/new")).toHaveLength(2);
    // 新規セッションには履歴全体が送られる（差分の resource は付かない）。
    const prompt = calls("session/prompt")[1]?.params?.prompt ?? [];
    const history = (prompt[0] as { resource?: { uri?: string; text?: string } })?.resource;
    expect(history?.uri).toBe("context://history.md");
    expect(history?.text).toContain("other member question");
    expect(prompt.some((item) => JSON.stringify(item).includes("history-delta"))).toBe(false);
    const saved = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(saved.sessions["c\nmember"].appendedIds).toEqual([]);
  });

  it("does not reuse a session whose absorbed request id is missing from prior", async () => {
    const a = adapter();
    await a.start(input()).completion;
    const next = input(true);
    next.claim.confirmed_history = [
      entry("prior", 1),
      entry("a1", 3, "答え\n", "member"),
      entry("m2", 4),
    ];
    expect(await a.start(next).completion).toMatchObject({
      sessionOutcome: { mode: "fresh_with_history" },
    });
    expect(calls("session/new")).toHaveLength(2);
    expect(calls("session/close")).toHaveLength(1);
  });

  it("loads a session file that predates appendedIds and keeps working", async () => {
    const a = adapter();
    await a.start(input()).completion;
    await a.shutdown();
    const tablePath = join(home, "acp-sessions.json");
    const data = JSON.parse(readFileSync(tablePath, "utf8"));
    delete data.sessions["c\nmember"].appendedIds;
    await writeFile(tablePath, JSON.stringify(data));
    const b = adapter();
    expect(await b.start(input(true)).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/resume")).toHaveLength(1);
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(saved.sessions["c\nmember"].appendedIds).toEqual([]);
  });

  it("caps the re-sent history to the configured history limit", async () => {
    const a = adapter("normal", { limits: { historyBytes: 600 } });
    const job = input();
    job.claim.confirmed_history = [
      entry("old", 1, "x".repeat(200)),
      entry("prior", 2, "y".repeat(200)),
      entry("m1", 3),
    ];
    expect(await a.start(job).completion).toMatchObject({ kind: "completed" });
    const prompt = calls("session/prompt")[0]?.params?.prompt ?? [];
    const history = (prompt[0] as { resource?: { text?: string } })?.resource?.text ?? "";
    expect(utf8ByteLength(history)).toBeLessThanOrEqual(600);
    expect(history).toContain("[older history omitted: 1 entries]");
    expect(history).not.toContain("x".repeat(200));
    expect(history).toContain("y".repeat(200));
  });

  it("records only the delta entries that survived the cap and re-sends the dropped ones", async () => {
    const a = adapter("normal", { limits: { historyBytes: 600 } });
    expect((await a.start(input()).completion).kind).toBe("completed");
    const second = input(true);
    second.claim.confirmed_history.splice(
      3,
      0,
      entry("ext1", 5, "e".repeat(400)),
      entry("ext2", 6, "f".repeat(400)),
    );
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    type Resource = { resource?: { uri?: string; text?: string } };
    const deltaPrompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    const deltaText = deltaPrompt[0]?.resource?.text ?? "";
    expect(deltaPrompt[0]?.resource?.uri).toBe("context://history-delta.md");
    expect(utf8ByteLength(deltaText)).toBeLessThanOrEqual(600);
    expect(deltaText).toContain("[older history omitted: 1 entries]");
    expect(deltaText).toContain("f".repeat(400));
    expect(deltaText).not.toContain("e".repeat(400));
    // 上限で落ちた ext1 は送信されていないので追記済みとして記録しない。
    const saved = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(saved.sessions["c\nmember"].appendedIds).toEqual(["ext2"]);

    // 次ターンでは未送信の ext1 だけが差分として再送される。
    const third = input(true);
    third.claim.job.message_id = "m3";
    third.claim.job.turn_seq = 8;
    third.claim.confirmed_history = [
      entry("prior", 1),
      entry("m1", 2),
      entry("a1", 3, "答え\n", "member"),
      entry("ext1", 5, "e".repeat(400)),
      entry("ext2", 6, "f".repeat(400)),
      entry("m2", 4),
      entry("a2", 5, "答え\n", "member"),
      entry("m3", 8),
    ];
    expect(await a.start(third).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(3);
    const thirdPrompt = (prompts[2]?.params?.prompt ?? []) as Resource[];
    expect(thirdPrompt[0]?.resource?.uri).toBe("context://history-delta.md");
    expect(thirdPrompt[0]?.resource?.text).toContain("e".repeat(400));
    expect(thirdPrompt[0]?.resource?.text).not.toContain("f".repeat(400));
    // 追記済み id は送信順ではなく正本の履歴順で記録される。
    const savedAfterRetry = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(savedAfterRetry.sessions["c\nmember"].appendedIds).toEqual(["ext1", "ext2"]);

    // 4 ターン目は再利用でき、既に送信済みの ext1 / ext2 を再送しない。
    const fourth = input(true);
    fourth.claim.job.message_id = "m4";
    fourth.claim.job.turn_seq = 10;
    fourth.claim.confirmed_history = [
      entry("prior", 1),
      entry("m1", 2),
      entry("a1", 3, "答え\n", "member"),
      entry("ext1", 5, "e".repeat(400)),
      entry("ext2", 6, "f".repeat(400)),
      entry("m2", 4),
      entry("a2", 5, "答え\n", "member"),
      entry("m3", 8),
      entry("a3", 9, "答え\n", "member"),
      entry("m4", 10),
    ];
    expect(await a.start(fourth).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const allPrompts = calls("session/prompt");
    expect(allPrompts).toHaveLength(4);
    const fourthPrompt = (allPrompts[3]?.params?.prompt ?? []) as Resource[];
    const fourthJson = JSON.stringify(fourthPrompt);
    expect(fourthJson).not.toContain("e".repeat(400));
    expect(fourthJson).not.toContain("f".repeat(400));
  });

  it("records only the fresh entries that survived the cap and re-sends the dropped ones", async () => {
    type Resource = { resource?: { uri?: string; text?: string } };
    const priorHistory = [entry("old", 1, "x".repeat(400)), entry("prior", 2, "y".repeat(400))];
    const full = utf8ByteLength(serializeStructuredHistory(priorHistory));
    // 履歴単体では 1 entry だけ落ちる上限（古い old が落ち、prior が残る）。
    const a = adapter("normal", { limits: { historyBytes: full - 1 } });
    const job = input();
    job.claim.confirmed_history = [...priorHistory, entry("m1", 3)];
    expect(await a.start(job).completion).toMatchObject({ kind: "completed" });
    const historyPrompt = (calls("session/prompt")[0]?.params?.prompt ?? []) as Resource[];
    expect(historyPrompt[0]?.resource?.uri).toBe("context://history.md");
    expect(historyPrompt[0]?.resource?.text).toBe(
      serializeStructuredHistory(priorHistory, full - 1),
    );
    expect(historyPrompt[0]?.resource?.text).not.toContain("x".repeat(400));
    // 実際に送信した entry のみが作成時履歴として記録される。
    const tablePath = join(home, "acp-sessions.json");
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(saved.sessions["c\nmember"].creationPriorIds).toEqual(["prior"]);

    // 2 ターン目は再利用し、作成時に落ちた old の本文を差分として送り直す。
    const second = input(true);
    second.claim.confirmed_history = [
      ...priorHistory,
      entry("m1", 3),
      entry("a1", 4, "答え\n", "member"),
      entry("m2", 5),
    ];
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const deltaPrompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    expect(deltaPrompt[0]?.resource?.uri).toBe("context://history-delta.md");
    expect(deltaPrompt[0]?.resource?.text).toContain("x".repeat(400));
    const savedAfterDelta = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(savedAfterDelta.sessions["c\nmember"].creationPriorIds).toEqual(["prior"]);
    expect(savedAfterDelta.sessions["c\nmember"].appendedIds).toEqual(["old"]);

    // 3 ターン目は落ちていた entry を再送しない。
    const third = input(true);
    third.claim.job.message_id = "m3";
    third.claim.job.turn_seq = 8;
    third.claim.confirmed_history = [
      ...priorHistory,
      entry("m1", 3),
      entry("a1", 4, "答え\n", "member"),
      entry("m2", 5),
      entry("a2", 6, "答え\n", "member"),
      entry("m3", 7),
    ];
    expect(await a.start(third).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const prompts = calls("session/prompt");
    expect(prompts).toHaveLength(3);
    const thirdPrompt = (prompts[2]?.params?.prompt ?? []) as Resource[];
    expect(thirdPrompt).toEqual([{ type: "text", text: serializeCurrentTurn(entry("m3", 7)) }]);
  });

  it("charges the auxiliary context against the fresh history cap", async () => {
    const priorHistory = [entry("old", 1, "x".repeat(600)), entry("prior", 2, "y".repeat(600))];
    const aux = { root_message: entry("root", 0, "a".repeat(200)) };
    const auxBytes = utf8ByteLength(serializeAuxiliaryContext(aux));
    // 履歴単体は上限に収まるが、補助コンテキストと合算すると上限を超える。
    const full = serializeStructuredHistory(priorHistory);
    const limit = utf8ByteLength(full);
    expect(limit + auxBytes).toBeGreaterThan(limit);
    const a = adapter("normal", { limits: { historyBytes: limit } });
    const job = input();
    job.claim.confirmed_history = [...priorHistory, entry("m1", 3)];
    job.claim.auxiliary_context = aux;
    expect(await a.start(job).completion).toMatchObject({ kind: "completed" });
    type Resource = { resource?: { uri?: string; text?: string } };
    const prompt = (calls("session/prompt")[0]?.params?.prompt ?? []) as Resource[];
    const history = prompt.find((item) => item.resource?.uri === "context://history.md");
    const historyText = history?.resource?.text ?? "";
    expect(utf8ByteLength(historyText)).toBeLessThanOrEqual(limit - auxBytes);
    expect(historyText).toBe(serializeStructuredHistory(priorHistory, limit - auxBytes));
    expect(historyText).toContain("[older history omitted: 1 entries]");
    expect(historyText).not.toContain("x".repeat(600));
    expect(historyText).toContain("y".repeat(600));
    const auxResource = prompt.find((item) => item.resource?.uri === "context://auxiliary.md");
    expect(utf8ByteLength(auxResource?.resource?.text ?? "")).toBe(auxBytes);
  });

  it("bundles the updated auxiliary context on a reuse turn and records its hash", async () => {
    type Resource = { resource?: { uri?: string; text?: string } };
    const a = adapter();
    const first = input();
    const firstAux = { root_message: entry("root", 0, "first version") };
    first.claim.auxiliary_context = firstAux;
    expect(await a.start(first).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    const firstPrompt = (calls("session/prompt")[0]?.params?.prompt ?? []) as Resource[];
    const firstAuxResource = firstPrompt.find(
      (item) => item.resource?.uri === "context://auxiliary.md",
    );
    expect(firstAuxResource?.resource?.text).toBe(serializeAuxiliaryContext(firstAux));

    const second = input(true);
    const secondAux = { root_message: entry("root", 0, "second version") };
    second.claim.auxiliary_context = secondAux;
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/new")).toHaveLength(1);
    const secondPrompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    const secondAuxResource = secondPrompt.find(
      (item) => item.resource?.uri === "context://auxiliary.md",
    );
    expect(secondAuxResource?.resource?.text).toBe(serializeAuxiliaryContext(secondAux));
    const saved = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(saved.sessions["c\nmember"].auxiliaryHash).toBe(
      sha256(serializeAuxiliaryContext(secondAux)),
    );
  });

  it("sends no auxiliary resource on a reuse turn when it is unchanged", async () => {
    const a = adapter();
    const first = input();
    first.claim.auxiliary_context = { root_message: entry("root", 0, "same version") };
    expect(await a.start(first).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    const second = input(true);
    second.claim.auxiliary_context = { root_message: entry("root", 0, "same version") };
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/prompt")[1]?.params?.prompt).toEqual([
      { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
    ]);
  });

  it("discards the session when the auxiliary context serializes to empty", async () => {
    const a = adapter();
    const first = input();
    first.claim.auxiliary_context = { root_message: entry("root", 0, "first version") };
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    const second = input(true);
    second.claim.auxiliary_context = {};
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    expect(calls("session/new")).toHaveLength(2);
    expect(calls("session/close")).toHaveLength(1);
  });

  it("keeps the session and the recorded hash when the auxiliary field is absent", async () => {
    const a = adapter();
    const aux = { root_message: entry("root", 0, "first version") };
    const first = input();
    first.claim.auxiliary_context = aux;
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    expect(await a.start(input(true)).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/prompt")[1]?.params?.prompt).toEqual([
      { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
    ]);
    const saved = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(saved.sessions["c\nmember"].auxiliaryHash).toBe(sha256(serializeAuxiliaryContext(aux)));
  });

  it("bundles the auxiliary context when the record has no recorded hash", async () => {
    type Resource = { resource?: { uri?: string; text?: string } };
    const aux = { root_message: entry("root", 0, "unchanged version") };
    const a = adapter();
    const first = input();
    first.claim.auxiliary_context = aux;
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    await a.shutdown();
    const tablePath = join(home, "acp-sessions.json");
    const data = JSON.parse(readFileSync(tablePath, "utf8"));
    delete data.sessions["c\nmember"].auxiliaryHash;
    await writeFile(tablePath, JSON.stringify(data));
    const b = adapter();
    const second = input(true);
    second.claim.auxiliary_context = aux;
    expect(await b.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/resume")).toHaveLength(1);
    const secondPrompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    const bundled = secondPrompt.find((item) => item.resource?.uri === "context://auxiliary.md");
    expect(bundled?.resource?.text).toBe(serializeAuxiliaryContext(aux));
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(saved.sessions["c\nmember"].auxiliaryHash).toBe(sha256(serializeAuxiliaryContext(aux)));
  });

  it("charges the bundled auxiliary context against the delta history cap", async () => {
    type Resource = { resource?: { uri?: string; text?: string } };
    const firstAux = { root_message: entry("root", 0, "a".repeat(200)) };
    const secondAux = { root_message: entry("root", 0, "b".repeat(200)) };
    const auxBytes = utf8ByteLength(serializeAuxiliaryContext(secondAux));
    const deltaEntries = [entry("ext1", 5, "e".repeat(400)), entry("ext2", 6, "f".repeat(400))];
    const fullDelta = serializeStructuredHistory(deltaEntries);
    // 差分単体は上限に収まるが、補助コンテキストと合算すると上限を超える。
    const limit = auxBytes + utf8ByteLength(fullDelta) - 1;
    const a = adapter("normal", { limits: { historyBytes: limit } });
    const first = input();
    first.claim.auxiliary_context = firstAux;
    expect(await a.start(first).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });

    const second = input(true);
    second.claim.auxiliary_context = secondAux;
    second.claim.confirmed_history.splice(3, 0, ...deltaEntries);
    expect(await a.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    const prompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    const deltaResource = prompt.find(
      (item) => item.resource?.uri === "context://history-delta.md",
    );
    const deltaText = deltaResource?.resource?.text ?? "";
    expect(utf8ByteLength(deltaText)).toBeLessThanOrEqual(limit - auxBytes);
    expect(deltaText).toBe(serializeStructuredHistory(deltaEntries, limit - auxBytes));
    expect(deltaText).toContain("[older history omitted: 1 entries]");
    expect(deltaText).not.toContain("e".repeat(400));
    expect(deltaText).toContain("f".repeat(400));
    const bundled = prompt.find((item) => item.resource?.uri === "context://auxiliary.md");
    expect(bundled?.resource?.text).toBe(serializeAuxiliaryContext(secondAux));
  });

  it("records the empty auxiliary hash when an old-format record meets an empty auxiliary", async () => {
    const aux = { root_message: entry("root", 0, "first version") };
    const a = adapter();
    const first = input();
    first.claim.auxiliary_context = aux;
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    await a.shutdown();
    const tablePath = join(home, "acp-sessions.json");
    const data = JSON.parse(readFileSync(tablePath, "utf8"));
    delete data.sessions["c\nmember"].auxiliaryHash;
    await writeFile(tablePath, JSON.stringify(data));
    const b = adapter();
    const second = input(true);
    second.claim.auxiliary_context = {};
    expect(await b.start(second).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("session/prompt")[1]?.params?.prompt).toEqual([
      { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
    ]);
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(saved.sessions["c\nmember"].auxiliaryHash).toBe(sha256(""));
  });

  it("re-sends the auxiliary update in full on the turn after a failed bundled turn", async () => {
    type Resource = { resource?: { uri?: string; text?: string } };
    const a = adapter();
    const first = input();
    first.claim.auxiliary_context = { root_message: entry("root", 0, "first version") };
    expect(await a.start(first).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    // ホストを穏当に終了させ、セッションレコードを表に残す（後続アダプタが同じ
    // プロバイダーセッションを再開できるようにする）。
    await a.shutdown();

    // 2 ターン目は再利用ターンとして、更新後の補助コンテキストを同梱して送信するが、
    // 空応答で失敗する。失敗ターンは記録済みハッシュを更新せず、セッションレコードも
    // 残さない（送信前に削除され、成功時のみ再登録される）。
    const b = adapter("empty");
    const second = input(true);
    const secondAux = { root_message: entry("root", 0, "second version") };
    second.claim.auxiliary_context = secondAux;
    expect(await b.start(second).completion).toMatchObject({
      kind: "failed",
      errorCode: "CLI_RESPONSE_INVALID",
    });
    // 2 ターン目は既存のプロバイダーセッションを再開して再利用している。
    expect(calls("session/new")).toHaveLength(1);
    expect(calls("session/resume")).toHaveLength(1);
    // 失敗ターンも送信自体は行われており、更新後の補助コンテキストを同梱していた。
    const secondPrompt = (calls("session/prompt")[1]?.params?.prompt ?? []) as Resource[];
    const failedBundle = secondPrompt.find(
      (item) => item.resource?.uri === "context://auxiliary.md",
    );
    expect(failedBundle?.resource?.text).toBe(serializeAuxiliaryContext(secondAux));
    const tableAfterFailure = JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8"));
    expect(tableAfterFailure.sessions["c\nmember"]).toBeUndefined();
    await b.shutdown();

    // 3 ターン目は再利用ではなく新規セッションになり、更新後の補助コンテキストを
    // 全量で送り直す（更新が失われない）。
    const c = adapter();
    const third = input(true);
    third.claim.auxiliary_context = secondAux;
    expect(await c.start(third).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    const thirdPrompt = (calls("session/prompt")[2]?.params?.prompt ?? []) as Resource[];
    const bundled = thirdPrompt.find((item) => item.resource?.uri === "context://auxiliary.md");
    expect(bundled?.resource?.text).toBe(serializeAuxiliaryContext(secondAux));
  });

  it("fails a silent stream with stream_silence well before the overall timeout", async () => {
    const a = adapter("silent", { timeoutMs: 30_000, streamSilenceMs: 200 });
    const startedAt = Date.now();
    const outcome = await a.start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "CLI_TIMEOUT",
      outcomeUnknown: true,
      sessionDirty: true,
    });
    const message = outcome.kind === "failed" ? (outcome.errorMessage ?? "") : "";
    expect(message).toContain("stream_silence");
    expect(message).not.toContain("print_timeout");
    expect(JSON.parse(message)).toMatchObject({
      stage: "collect",
      reason: "stream_silence",
      provider_status: "TIMEOUT",
    });
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(calls("session/cancel")).toHaveLength(1);
    expect(calls("print")).toHaveLength(0);
  }, 25_000);

  it("takes the cancel/settle path on stream silence and keeps a terminal reply", async () => {
    const a = adapter("hold", { timeoutMs: 30_000, streamSilenceMs: 200 });
    const startedAt = Date.now();
    const outcome = await a.start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "CLI_TIMEOUT",
      partialContentMd: "答え",
    });
    const message = outcome.kind === "failed" ? (outcome.errorMessage ?? "") : "";
    expect(JSON.parse(message)).toMatchObject({ reason: "stream_silence" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(calls("session/cancel")).toHaveLength(1);
  }, 20_000);

  it("completes a chunking turn with the same silence settings", async () => {
    const a = adapter("normal", { timeoutMs: 30_000, streamSilenceMs: 200 });
    expect(await a.start(input()).completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
    });
  }, 20_000);

  it("takes the silence path when the reply lands after the threshold but inside the poll slice", async () => {
    // 無音閾値 10ms、ポーリングのスライス 50ms、端末応答は約 30ms 後に到着する。
    const a = adapter("slow_reply", { timeoutMs: 30_000, streamSilenceMs: 10 });
    const outcome = await a.start(input()).completion;
    expect(outcome).toMatchObject({ kind: "failed", errorCode: "CLI_TIMEOUT" });
    const message = outcome.kind === "failed" ? (outcome.errorMessage ?? "") : "";
    expect(JSON.parse(message)).toMatchObject({
      stage: "collect",
      reason: "stream_silence",
      provider_status: "TIMEOUT",
    });
  }, 20_000);

  it("does not terminate the host when the terminal reply lands inside a poll sleep", async () => {
    const a = adapter("cancel_replies_end_turn", { timeoutMs: 30_000 });
    const h = a.start(input());
    await vi.waitFor(() => expect(calls("session/prompt")).toHaveLength(1), {
      timeout: 2_000,
      interval: 1,
    });
    const pid = calls("spawn")[0]?.pid ?? 0;
    expect(pid).toBeGreaterThan(1);
    // 端末応答は stop() の cancel の直後に届き、ポーリングは約 50ms 後に
    // 目覚める。猶予 30ms はその間で切れるため、端末状態をポーリングループ
    // 任せにすると stop() が「未確定」と誤認してホストを終了してしまう。
    expect(await h.stop(30, 50)).toBe("exited");
    expect(h.isStopConfirmed?.()).toBe(true);
    expect(h.cancellationOutcomeUnknown?.()).toBe(false);
    expect(await h.completion).toMatchObject({ kind: "completed" });
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 20_000);

  it("never trips stream silence while chunks keep arriving", async () => {
    const a = adapter("drip", { timeoutMs: 30_000, streamSilenceMs: 400 });
    const startedAt = Date.now();
    expect(await a.start(input()).completion).toMatchObject({ kind: "completed" });
    // 総時間は無音閾値を超えるが、受信が続くため検知されない。
    expect(Date.now() - startedAt).toBeGreaterThan(400);
  }, 20_000);
});

it("resolves the opt-in from env or the selected provider home and switches the factory", async () => {
  const env = {
    WORKER_URL: "http://127.0.0.1:8787",
    RUNNER_AUTH_TOKEN: "test",
    RUNNER_ID: "runner",
    RUNTIME_ENV_ID: "env",
    RUNNER_STATE_DIR: root,
    RUNNER_TMP_DIR: root,
  };
  const off = loadConfig(env);
  expect(off.geminiAcpEnabled).toBe(false);
  expect(createDefaultAdapters(off).get("gemini_agy")).toBeInstanceOf(GeminiAgyAdapter);
  for (const flag of ["1", "true"]) {
    expect(loadConfig({ ...env, RUNNER_GEMINI_ACP: flag }).geminiAcpEnabled).toBe(true);
  }
  const dir = join(root, "provider-homes", "gemini_agy");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "acp-enabled.flag"), "");
  const on = loadConfig({ ...env, RUNNER_GEMINI_ACP: "0" });
  expect(on.geminiAcpEnabled).toBe(true);
  expect(createDefaultAdapters(on).get("gemini_agy")).toBeInstanceOf(GeminiAcpAdapter);
  expect(loadConfig({ ...env, RUNNER_PROVIDER_HOMES_ROOT: home }).geminiAcpEnabled).toBe(false);
});

it("wires selected documents through the production factory on first prompt only", async () => {
  const config = loadConfig({
    WORKER_URL: "http://127.0.0.1:8787",
    RUNNER_AUTH_TOKEN: "test",
    RUNNER_ID: "runner",
    RUNTIME_ENV_ID: "env",
    RUNNER_STATE_DIR: root,
    RUNNER_TMP_DIR: root,
    RUNNER_GEMINI_ACP: "1",
    AGY_BIN: bin,
  });
  home = join(root, "provider-homes", "gemini_agy");
  const docs = [{ id: "doc", displayName: "d", contentMd: "unique subject 431" }];
  const a = createDefaultAdapters(config, docs).get("gemini_agy");
  if (!(a instanceof GeminiAcpAdapter)) throw new Error("expected ACP factory path");
  adapters.push(a);
  expect((await a.start(input()).completion).kind).toBe("completed");
  expect((await a.start(input(true)).completion).kind).toBe("completed");
  const resource = {
    type: "resource",
    resource: {
      uri: "context://documents.md",
      mimeType: "text/markdown",
      text: serializeSelectedDocuments(docs),
    },
  };
  const prompts = calls("session/prompt");
  const first = prompts[0]?.params?.prompt ?? [];
  expect(
    first.filter((p) => (p as typeof resource)?.resource?.uri === resource.resource.uri),
  ).toEqual([resource]);
  expect(prompts[1]?.params?.prompt).toEqual([
    { type: "text", text: serializeCurrentTurn(entry("m2", 4)) },
  ]);
});

it("persists a late job child and unregisters it through the Executor lifecycle", async () => {
  const deps = { stateDir: root, tmpDir: root };
  const registry = await ChildrenRegistry.load(deps);
  let report: ((pid: number, pgid?: number) => void) | undefined;
  const handle: ExecutionHandle = {
    completion: Promise.resolve({ kind: "failed", errorCode: "fixture" }),
    partialContent: () => null,
    stop: async () => "exited",
    onChildStarted: (f) => {
      report = f;
    },
  };
  const release = trackExecutionChild(handle, registry, "late", "2026-12-21T01:02:03.000Z");
  expect(registry.list()).toEqual([]);
  if (!report) throw new Error("late pid subscriber missing");
  report(process.pid, process.pid);
  await vi.waitFor(() => expect(registry.list()).toHaveLength(1));
  expect((await ChildrenRegistry.load(deps)).list()).toMatchObject([
    {
      pid: process.pid,
      pgid: process.pid,
      proc_start_ticks: expect.any(Number),
      job_id: "late",
    },
  ]);
  await release();
  expect((await ChildrenRegistry.load(deps)).list()).toEqual([]);
});

it.each(["malformed", "invalid", "no_ticks", "no_argv", "empty_argv", "denied"])(
  "retains uncertain orphan evidence and forbids spawning: %s",
  async (kind) => {
    const path = join(home, "acp-host.json");
    const bytes =
      kind === "malformed"
        ? "{"
        : JSON.stringify({
            pid: kind === "invalid" ? "123" : process.pid === 37 ? 38 : 37,
            procStartTicks: 42,
            startedAt: "2026-12-21T00:00:00Z",
          });
    await writeFile(path, bytes);
    const signal = vi.fn();
    const ops = {
      probe: () => {
        if (kind === "denied") throw Object.assign(new Error(), { code: "EPERM" });
      },
      ticks: () => (kind === "no_ticks" ? null : 42),
      argv: () => {
        if (kind === "no_argv") throw new Error();
        return kind === "empty_argv" ? "" : `${bin}\0acp\0`;
      },
      signal,
    };
    await expect(reapAcpHost(path, bin, ops)).rejects.toThrow();
    expect(signal).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(bytes);
    if (kind === "malformed" || kind === "invalid") {
      // Broken evidence also blocks the real adapter path; no fake signal fixture is needed.
      const a = adapter();
      expect(await a.start(input()).completion).toMatchObject({ contentMd: "printed" });
      expect(calls("spawn")).toHaveLength(0);
      expect(readFileSync(path, "utf8")).toBe(bytes);
      await expect(a.shutdown()).rejects.toThrow();
      adapters.splice(adapters.indexOf(a), 1);
    }
  },
);

it.each(["gone", "reused", "other_command", "same"])(
  "reaps only proven ACP ownership: %s",
  async (kind) => {
    const path = join(home, "acp-host.json");
    await writeFile(
      path,
      JSON.stringify({
        pid: process.pid === 37 ? 38 : 37,
        procStartTicks: 42,
        startedAt: "2026-12-21T00:00:00Z",
      }),
    );
    let gone = kind === "gone";
    const signal = vi.fn(() => {
      gone = true;
    });
    await reapAcpHost(path, bin, {
      probe: () => {
        if (gone) throw Object.assign(new Error(), { code: "ESRCH" });
      },
      ticks: () => (kind === "reused" ? 43 : 42),
      argv: () => (kind === "other_command" ? "other\0" : `${bin}\0acp\0`),
      signal,
    });
    expect(signal.mock.calls.length).toBe(kind === "same" ? 1 : 0);
    expect(existsSync(path)).toBe(false);
  },
);

it("never reports TERM/KILL as confirmation without observing exit", async () => {
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 900,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const h = new AcpHost(fakeChild as unknown as ChildProcessWithoutNullStreams, 1, () => {}, 2);
  await expect(h.terminate(true)).rejects.toThrow("host_exit_unconfirmed");
  expect(fakeChild.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  expect(await h.waitForExit(0)).toBe(false);
  Object.assign(fakeChild, { signalCode: "SIGKILL" });
  fakeChild.emit("exit");
  await expect(h.terminate(true)).resolves.toBeUndefined();
});

it("keeps ACP observation fields in the Executor complete payload and hash", async () => {
  const a = adapter("cache_hit");
  const current = input();
  const config = loadConfig({
    WORKER_URL: "https://worker.invalid",
    RUNNER_AUTH_TOKEN: "test",
    RUNNER_ID: "runner",
    RUNTIME_ENV_ID: "env",
    RUNNER_STATE_DIR: root,
    RUNNER_TMP_DIR: root,
  });
  let claimed = false;
  const commits: {
    session_outcome: Record<string, unknown>;
    payload: { content_md: string };
    runtime_env_id: string | null;
    payload_hash: string;
  }[] = [];
  const api = new WorkerApi({
    baseUrl: config.workerUrl,
    authToken: "test",
    async fetchFn(url, init) {
      const action = new URL(String(url)).pathname.split("/").at(-1);
      if (action === "claim") {
        if (claimed) return new Response(null, { status: 204 });
        claimed = true;
        return Response.json(current.claim);
      }
      if (action === "started") return Response.json({ started_at: new Date().toISOString() });
      if (action === "heartbeat")
        return Response.json({
          cancel_requested: false,
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
      if (action !== "complete") throw new Error(`unexpected worker method: ${action}`);
      commits.push(JSON.parse(String(init?.body)));
      return Response.json({ server_seq: 3, committed: true, result_id: "j1:1" });
    },
  });
  const executor = new JobExecutor({
    config,
    api,
    adapters: new Map([[a.providerId, a]]),
    children: await ChildrenRegistry.load(config),
    slots: new SlotManager({ maxTotal: 1, maxPerProvider: 1 }),
  });
  try {
    await executor.start();
    executor.requestClaim();
    await vi.waitFor(() => expect(commits).toHaveLength(1), { timeout: 8_000 });
    const commit = commits[0];
    if (!commit) throw new Error("no complete");
    expect(commit.session_outcome).toMatchObject({
      adapter_start_form: "fresh",
      adapter_start_reason: "no_record",
      usage: { cached_tokens: 7 },
    });
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          content_md: commit.payload.content_md,
          runtime_env_id: commit.runtime_env_id,
          session_outcome: commit.session_outcome,
        }),
      )
      .digest("hex");
    expect(commit.payload_hash).toBe(expected);
  } finally {
    await executor.stopAll();
  }
}, 15_000);

describe("accepted cancellation: ACP through Executor to Worker", () => {
  it.each([
    { scenario: "hold", unknown: false, physicalExitAtReport: false },
    { scenario: "exit_without_terminal", unknown: true, physicalExitAtReport: true },
    { scenario: "lost_on_cancel", unknown: true, physicalExitAtReport: false },
  ])(
    "reports outcome independently of process exit ($scenario)",
    async ({ scenario, unknown, physicalExitAtReport }) => {
      const a = adapter(scenario);
      const config = loadConfig({
        WORKER_URL: "https://worker.invalid",
        RUNNER_AUTH_TOKEN: "test",
        RUNNER_ID: "runner",
        RUNTIME_ENV_ID: "env",
        RUNNER_STATE_DIR: root,
        RUNNER_TMP_DIR: root,
      });
      // Keep a prompt held until Executor accepts cancel; these are fixture budgets only.
      config.stopGraceMs = 500;
      config.executionConfirmMs = 250;
      const current = input();
      let claimed = false;
      const reports: { body: Record<string, unknown>; gone: boolean }[] = [];
      const api = new WorkerApi({
        baseUrl: config.workerUrl,
        authToken: "test",
        async fetchFn(url, init) {
          const action = new URL(String(url)).pathname.split("/").at(-1);
          switch (action) {
            case "claim":
              if (claimed) return new Response(null, { status: 204 });
              claimed = true;
              return Response.json(current.claim);
            case "started":
              return Response.json({ started_at: new Date().toISOString() });
            case "heartbeat":
              return Response.json({
                cancel_requested: false,
                lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
              });
            case "cancelled": {
              const pid = calls("spawn")[0]?.pid;
              if (!pid) throw new Error("no fixture host");
              let gone = false;
              try {
                process.kill(pid, 0);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
                gone = true;
              }
              reports.push({ body: JSON.parse(String(init?.body)), gone });
              return Response.json({ status: "cancelled" });
            }
            default:
              throw new Error(`unexpected worker method: ${action}`);
          }
        },
      });
      const executor = new JobExecutor({
        config,
        api,
        adapters: new Map([[a.providerId, a]]),
        children: await ChildrenRegistry.load(config),
        slots: new SlotManager({ maxTotal: 1, maxPerProvider: 1 }),
      });
      try {
        await executor.start();
        executor.requestClaim();
        await vi.waitFor(() => expect(calls("session/prompt")).toHaveLength(1), { timeout: 3_000 });
        executor.cancelJob(current.jobId);
        await vi.waitFor(() => expect(reports).toHaveLength(1), { timeout: 4_000 });
        expect(reports[0]).toMatchObject({
          gone: physicalExitAtReport,
          body: {
            lease_token: current.claim.lease_token,
            attempt_generation: current.claim.attempt_generation,
            outcome_unknown: unknown,
          },
        });
        expect(calls("session/cancel")).toHaveLength(1);
        expect(calls("print")).toHaveLength(0);
      } finally {
        await executor.stopAll();
      }
    },
    15_000,
  );
});

describe("shutdown with no first ACP job", () => {
  function fixture(ops: Parameters<typeof reapAcpHost>[2]) {
    return new GeminiAcpAdapter(
      { binaryPath: bin, providerHome: home, trialRootDir: join(root, "trials"), timeoutMs: 4_000 },
      ops,
    );
  }
  const recordedPid = () => (process.pid === 37 ? 38 : 37);
  const ownership = () => ({
    pid: recordedPid(),
    procStartTicks: 42,
    startedAt: "2026-12-21T00:00:00Z",
  });

  it("without a prior record stops without starting or creating a host", async () => {
    const signal = vi.fn(),
      probe = vi.fn();
    const a = fixture({ probe, ticks: () => null, argv: () => "", signal });
    await a.shutdown();
    expect(probe).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(join(home, "acp-host.json"))).toBe(false);
    expect(calls("spawn")).toHaveLength(0);
  });

  it.each([false, true])(
    "reaps a provable old host, serializing concurrent shutdowns (saved=%s)",
    async (saved) => {
      const path = join(home, "acp-host.json");
      const old = saved ? join(root, "old", "agy") : bin;
      await writeFile(
        path,
        JSON.stringify({ ...ownership(), ...(saved ? { binaryPath: old } : {}) }),
      );
      let gone = false;
      const signal = vi.fn(() => {
        gone = true;
      });
      const a = fixture({
        probe() {
          if (gone) throw Object.assign(new Error(), { code: "ESRCH" });
        },
        ticks: () => 42,
        argv: () => `${old}\0acp\0`,
        signal,
      });
      const stopped = a.shutdown();
      expect(a.shutdown()).toBe(stopped);
      await stopped;
      expect(signal.mock.calls).toEqual([[recordedPid(), "SIGTERM"]]);
      expect(gone).toBe(true);
      expect(existsSync(path)).toBe(false);
      expect(calls("spawn")).toHaveLength(0);
    },
  );

  it.each(["broken", "unreadable", "legacy-path-changed", "recorded-path-mismatch"])(
    "does not signal, erase or report success for an uncertain prior host: %s",
    async (kind) => {
      const path = join(home, "acp-host.json"),
        old = join(root, "prior", "agy");
      const raw =
        kind === "broken"
          ? "{"
          : JSON.stringify({
              ...ownership(),
              ...(kind === "recorded-path-mismatch" ? { binaryPath: bin } : {}),
            });
      await writeFile(path, raw);
      const signal = vi.fn();
      const ops = {
        probe: () => {},
        ticks: () => (kind === "unreadable" ? null : 42),
        argv: () => `${old}\0acp\0`,
        signal,
      };
      await expect(fixture(ops).shutdown()).rejects.toThrow();
      expect(signal).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(raw);
      expect(calls("spawn")).toHaveLength(0);
      if (kind === "legacy-path-changed") {
        // Same rule on first job: fall back (print child only); do not replace the old host.
        const a = fixture(ops);
        expect(await a.start(input()).completion).toMatchObject({ contentMd: "printed" });
        expect(calls("spawn")).toHaveLength(0);
        expect(calls("print")).toHaveLength(1);
        expect(signal).not.toHaveBeenCalled();
        expect(readFileSync(path, "utf8")).toBe(raw);
        await expect(a.shutdown()).rejects.toThrow();
      }
    },
  );
});

describe("Gemini ACP verified history transfer", () => {
  const fp = "1".repeat(64);
  const info = {
    jobId: "j1",
    executionSessionId: "generation-1",
    requestMessageId: "m1",
    resultMessageId: "a1",
    syncedHistoryFingerprint: fp,
    syncedThroughTurnSeq: 3,
    syncedThroughServerSeq: 3,
  };
  const table = () => readFileSync(join(home, "acp-sessions.json"), "utf8");
  const stored = () => JSON.parse(table()).sessions["c\nmember"];
  const ext = (id: string, i: number, body = id) => entry(id, 4 + i, body, "other");
  type FetchResult = import("./worker-api").FullHistoryResult;
  async function seed(a: GeminiAcpAdapter, first = input()) {
    first.claim.session_plan.execution_session_id = info.executionSessionId;
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    const id = stored().sessionId as string;
    a.confirmCommitted({ ...info, providerSessionId: id });
    return id;
  }
  function attempt(id: string, delta: HistoryEntry[], all = delta) {
    const original = input(true);
    const current = entry("m2", 4 + all.length);
    const full = [...original.claim.confirmed_history.slice(0, -1), ...all, current];
    const fetchFullHistory = vi.fn(
      async (): Promise<FetchResult> => ({ kind: "ok", entries: full }),
    );
    const job = { ...original, contextFetch: { fetchFullHistory } };
    job.claim.confirmed_history = [...delta, current];
    job.claim.session_plan = {
      mode: "reuse_provider_session",
      provider_session_id: id,
      execution_session_id: "execution",
      history_transfer: {
        mode: "delta_verified",
        synced_fingerprint: fp,
        synced_through_turn_seq: 3,
        synced_through_server_seq: 3,
        base_fingerprint: "2".repeat(64),
        base_entry_ids: full.slice(0, -1).map((e) => e.id),
        delta_entry_count: delta.length,
        full_entry_count: full.length,
      },
    };
    return { job, full, fetchFullHistory };
  }
  function expectPrepare(outcome: Awaited<ExecutionHandle["completion"]>, reason: string) {
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "SESSION_UNRESUMABLE",
      sessionDirty: false,
      outcomeUnknown: false,
    });
    if (outcome.kind !== "failed") throw Error("expected failure");
    const d = JSON.parse(outcome.errorMessage!);
    expect(d).toMatchObject({ stage: "prepare", reason, side_effect: "confirmed_not_started" });
    return d;
  }

  it("uses base order, only unsent entries, and never fetches an accepted delta", async () => {
    const a = adapter();
    const id = await seed(a);
    const x = ext("x", 0),
      y = ext("y", 1);
    const { job, fetchFullHistory } = attempt(id, [y, x], [x, y]);
    const before = JSON.stringify(job.claim);
    expect(await a.start(job).completion).toMatchObject({
      sessionOutcome: { adapter_start_form: "continued" },
    });
    expect(fetchFullHistory).not.toHaveBeenCalled();
    expect(calls("session/prompt").at(-1)?.params?.prompt).toMatchObject([
      { resource: { uri: "context://history-delta.md", text: serializeStructuredHistory([x, y]) } },
      { type: "text", text: serializeCurrentTurn(job.claim.confirmed_history.at(-1)!) },
    ]);
    expect(stored().appendedIds).toEqual(["x", "y"]);
    expect(JSON.stringify(job.claim)).toBe(before);
  });

  it.each(["fingerprint", "missing_result", "delta_gap"])(
    "recovers full body via %s",
    async (reason) => {
      const a = adapter();
      const id = await seed(a);
      const recovered = ext("recovered", 0),
        x = ext("x", 1);
      const { job, fetchFullHistory } = attempt(
        id,
        [x],
        reason === "delta_gap" ? [recovered, x] : [x],
      );
      let worker = a;
      if (reason === "fingerprint")
        job.claim.session_plan.history_transfer!.synced_fingerprint = "wrong";
      if (reason === "missing_result") {
        await a.shutdown();
        const f = JSON.parse(table());
        delete f.sessions["c\nmember"].absorbed[0].resultMessageId;
        await writeFile(join(home, "acp-sessions.json"), JSON.stringify(f));
        worker = adapter();
      }
      const before = JSON.stringify(job.claim);
      expect(await worker.start(job).completion).toMatchObject({
        sessionOutcome: { mode: "reuse_provider_session" },
      });
      expect(fetchFullHistory).toHaveBeenCalledTimes(1);
      expect(calls("session/prompt").at(-1)?.params?.prompt?.[0]).toMatchObject({
        resource: {
          text: serializeStructuredHistory(reason === "delta_gap" ? [recovered, x] : [x]),
        },
      });
      expect(JSON.stringify(job.claim)).toBe(before);
    },
  );

  it.each(["too_large", "failed"] as const)(
    "does not launch with %s full history",
    async (kind) => {
      const a = adapter(),
        id = await seed(a);
      const { job, fetchFullHistory } = attempt(id, [ext("x", 0)]);
      job.claim.session_plan.history_transfer!.synced_fingerprint = "mismatch";
      fetchFullHistory.mockResolvedValue(
        kind === "failed"
          ? { kind, reason: "network" }
          : { kind, entry: { id: "x", turn_seq: 4, server_seq: 4 } },
      );
      const before = table();
      expectPrepare(await a.start(job).completion, "history_full_" + kind);
      expect(calls("session/prompt")).toHaveLength(1);
      expect(calls("session/new")).toHaveLength(1);
      expect(calls("print")).toHaveLength(0);
      expect(table()).toBe(before);
    },
  );

  it.each(["verified", "full", "fresh"])(
    "rejects required entry truncation before provider use: %s",
    async (mode) => {
      const a = adapter("normal", { limits: { historyBytes: 300 } });
      const id = await seed(a);
      const x = ext("x", 0, "x".repeat(160)),
        y = ext("y", 1, "y".repeat(160));
      const { job, fetchFullHistory } = attempt(id, [x, y]);
      if (mode === "full") job.claim.session_plan.history_transfer!.synced_fingerprint = "stale";
      if (mode === "fresh") job.claim.job.effective_effort = "low";
      const before = table();
      const d = expectPrepare(await a.start(job).completion, "required_history_dropped");
      expect(d.dropped_count).toBeGreaterThan(0);
      expect(d.dropped_ids).toContain("x");
      expect(calls("session/new")).toHaveLength(1);
      expect(calls("session/prompt")).toHaveLength(1);
      expect(calls("session/close")).toHaveLength(0);
      expect(calls("print")).toHaveLength(0);
      expect(table()).toBe(before);
      expect(fetchFullHistory).toHaveBeenCalledTimes(mode === "verified" ? 0 : 1);
    },
  );

  it.each(["ok", "failed"])("fetches before fresh after resume refusal: %s", async (status) => {
    const first = adapter(),
      id = await seed(first);
    await first.shutdown();
    const a = adapter("no_resume");
    const { job, full, fetchFullHistory } = attempt(id, [ext("x", 0)]);
    let release!: (r: FetchResult) => void;
    fetchFullHistory.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const before = table(),
      h = a.start(job);
    await vi.waitFor(() => expect(fetchFullHistory).toHaveBeenCalledTimes(1));
    expect(calls("session/resume")).toHaveLength(1);
    expect(calls("session/new")).toHaveLength(1);
    release(
      status === "ok" ? { kind: "ok", entries: full } : { kind: "failed", reason: "offline" },
    );
    if (status === "ok") {
      expect(await h.completion).toMatchObject({
        sessionOutcome: { adapter_start_reason: "resume_failed" },
      });
      expect(calls("session/prompt").at(-1)?.params?.prompt).toMatchObject([
        { resource: { text: serializeStructuredHistory(full.slice(0, -1)) } },
        { type: "text", text: serializeCurrentTurn(full.at(-1)!) },
      ]);
    } else {
      expectPrepare(await h.completion, "history_full_failed");
      expect(calls("session/new")).toHaveLength(1);
      expect(table()).toBe(before);
    }
  });

  it.each(["type", "busy", "fallback"])(
    "materializes nonempty input at every spawn gate: %s",
    async (path) => {
      const a = adapter(
        path === "busy" ? "hold" : path === "fallback" ? "missing_method" : "normal",
      );
      const active = path === "busy" ? a.start(input()) : undefined;
      const { job, full, fetchFullHistory } = attempt("provider", [ext("x", 0)]);
      if (path === "type") job.claim.job.job_type = "organize";
      const before = JSON.stringify(job.claim);
      const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
      try {
        expect(await a.start(job).completion).toMatchObject({ contentMd: "printed" });
        expect(fetchFullHistory).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledTimes(1);
        const forwarded = spy.mock.calls[0]![0];
        expect(forwarded.claim.session_plan).toEqual({
          mode: "fresh_with_history",
          provider_session_id: null,
          execution_session_id: "execution",
        });
        expect(forwarded.claim.confirmed_history).toEqual(full);
        expect(forwarded.claim.confirmed_history.filter((e) => e.id === "m2")).toHaveLength(1);
        expect(JSON.stringify(job.claim)).toBe(before);
      } finally {
        spy.mockRestore();
        if (active) {
          await active.stop(1000, 1000);
          await active.completion;
        }
      }
    },
  );

  it.each(["failure", "wrong_order", "duplicate_current", "missing_current"])(
    "does not spawn after %s",
    async (cause) => {
      const { job, full, fetchFullHistory } = attempt("provider", [ext("x", 0)]);
      job.claim.job.job_type = "organize";
      if (cause === "failure") fetchFullHistory.mockRejectedValue(new Error("offline"));
      else
        fetchFullHistory.mockResolvedValue({
          kind: "ok",
          entries:
            cause === "wrong_order"
              ? [...full].reverse()
              : cause === "duplicate_current"
                ? [...full, full.at(-1)!]
                : full.slice(0, -1),
        });
      const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
      try {
        expectPrepare(
          await adapter().start(job).completion,
          cause === "failure" ? "history_full_failed" : "history_full_id_mismatch",
        );
        expect(spy).not.toHaveBeenCalled();
        expect(calls("print")).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("preserves the immediate empty-delta delegate handle after a bound ACP proof", async () => {
    const a = adapter();
    const id = await seed(a);
    const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    await mkdir(conversations, { recursive: true });
    await writeFile(join(conversations, id + ".db"), "");
    const { job, fetchFullHistory } = attempt(id, []);
    job.claim.job.job_type = "organize";
    const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
    try {
      const h = a.start(job);
      expect(spy.mock.calls[0]![0]).toBe(job);
      expect(fetchFullHistory).not.toHaveBeenCalled();
      await h.completion;
    } finally {
      spy.mockRestore();
    }
  });

  it("persists only the matching committed pair and ignores foreign or unknown origins", async () => {
    const a = adapter(),
      id = await seed(a);
    expect(stored()).toMatchObject({
      absorbed: [{ messageId: "m1", resultMessageId: "a1" }],
      syncedFingerprint: fp,
      syncedThroughTurnSeq: 3,
      syncedThroughServerSeq: 3,
    });
    const before = table();
    a.confirmCommitted({ ...info, requestMessageId: "unknown" });
    a.confirmCommitted({ ...info, providerSessionId: id + "x", syncedThroughServerSeq: 7 });
    expect(table()).toBe(before);
  });

  it("serializes the recovered union in base order but records only newly sent IDs", async () => {
    const a = adapter(),
      id = await seed(a);
    const x = ext("x", 0),
      prior = entry("prior", 1);
    // Reverse wire order and a noncanonical body must not leak into the recovered prompt.
    const { job, fetchFullHistory } = attempt(id, [x, { ...prior, content_md: "wire-only" }], [x]);
    job.claim.session_plan.history_transfer!.synced_fingerprint = "stale";
    expect(await a.start(job).completion).toMatchObject({
      sessionOutcome: { adapter_start_form: "continued" },
    });
    expect(fetchFullHistory).toHaveBeenCalledTimes(1);
    expect(calls("session/prompt").at(-1)?.params?.prompt?.[0]).toMatchObject({
      resource: { text: serializeStructuredHistory([prior, x]) },
    });
    expect(stored().appendedIds).toEqual(["x"]);
  });

  it.each(["ok", "offline", "absent"])(
    "requires the omitted prefix after complete then busy empty delta: %s",
    async (mode) => {
      const first = adapter("normal", { limits: { historyBytes: 450 } });
      const initial = input(),
        h = entry("H", 0, "prefix".repeat(180));
      initial.claim.confirmed_history.unshift(h);
      const id = await seed(first, initial);
      expect(stored()).toMatchObject({ creationPriorIds: ["prior"], syncedFingerprint: fp });
      await first.shutdown();
      const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
      await mkdir(conversations, { recursive: true });
      await writeFile(join(conversations, id + ".db"), "");
      const busy = adapter("hold"),
        other = input();
      other.claim.job.conversation_id = "unrelated";
      const active = busy.start(other);
      const { job, full, fetchFullHistory } = attempt(id, []);
      full.unshift(h);
      job.claim.session_plan.history_transfer!.base_entry_ids.unshift("H");
      job.claim.session_plan.history_transfer!.full_entry_count++;
      if (mode === "offline")
        fetchFullHistory.mockResolvedValue({ kind: "failed", reason: "offline" });
      const candidate = mode === "absent" ? { ...job, contextFetch: undefined } : job;
      const original = JSON.stringify(candidate.claim);
      const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
      try {
        await vi.waitFor(() => expect(calls("session/prompt")).toHaveLength(2));
        const before = table();
        const outcome = await busy.start(candidate).completion;
        if (mode === "ok") {
          expect(outcome).toMatchObject({ kind: "completed", contentMd: "printed" });
          expect(spy).toHaveBeenCalledTimes(1);
          const forwarded = spy.mock.calls[0]![0];
          expect(forwarded.claim.confirmed_history).toEqual(full);
          expect(forwarded.claim.session_plan).toEqual({
            mode: "fresh_with_history",
            provider_session_id: null,
            execution_session_id: "execution",
          });
          expect(calls("print")).toHaveLength(1);
          expect(calls("print")[0]).not.toMatchObject({
            argv: expect.arrayContaining(["--conversation", id]),
          });
        } else {
          expectPrepare(outcome, "history_full_failed");
          expect(spy).not.toHaveBeenCalled();
          expect(calls("print")).toHaveLength(0);
        }
        expect(fetchFullHistory).toHaveBeenCalledTimes(mode === "absent" ? 0 : 1);
        expect(table()).toBe(before);
        expect(JSON.stringify(candidate.claim)).toBe(original);
      } finally {
        spy.mockRestore();
        await active.stop(1000, 1000);
        await active.completion;
      }
    },
  );

  it("does not treat a provider DB alone as an ACP proof", async () => {
    const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    await mkdir(conversations, { recursive: true });
    await writeFile(join(conversations, "provider.db"), "");
    const a = adapter(),
      { job, full, fetchFullHistory } = attempt("provider", []);
    job.claim.job.job_type = "organize";
    const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
    try {
      expect(await a.start(job).completion).toMatchObject({ contentMd: "printed" });
      expect(fetchFullHistory).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0].claim).toMatchObject({
        confirmed_history: full,
        session_plan: { mode: "fresh_with_history", provider_session_id: null },
      });
      expect(existsSync(join(home, "acp-sessions.json"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects true recovered union overflow at the default history budget without changing the record", async () => {
    const a = adapter(),
      id = await seed(a);
    const big = [ext("big-old", 0, "a".repeat(40960)), ext("big-new", 1, "b".repeat(40960))];
    const { job, fetchFullHistory } = attempt(id, big);
    job.claim.session_plan.history_transfer!.synced_fingerprint = "stale";
    const before = table();
    const d = expectPrepare(await a.start(job).completion, "required_history_dropped");
    expect(d.dropped_ids).toContain("big-old");
    expect(fetchFullHistory).toHaveBeenCalledTimes(1);
    expect(calls("session/prompt")).toHaveLength(1);
    expect(calls("print")).toHaveLength(0);
    expect(table()).toBe(before);
  });

  it("keeps the recovered empty claim through a later dispatch refusal", async () => {
    const first = adapter(),
      id = await seed(first);
    await first.shutdown();
    const a = adapter("missing_method");
    const { job, full, fetchFullHistory } = attempt(id, []);
    job.claim.session_plan.history_transfer!.synced_fingerprint = "stale";
    const spy = vi.spyOn(GeminiAgyAdapter.prototype, "start");
    try {
      expect(await a.start(job).completion).toMatchObject({ contentMd: "printed" });
      expect(fetchFullHistory).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0].claim).toMatchObject({
        confirmed_history: full,
        session_plan: { mode: "fresh_with_history", provider_session_id: null },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("does not bind foreign generation, conflicting result, or unproven legacy pairs", async () => {
    const a = adapter(),
      id = await seed(a);
    const before = table();
    for (const change of [
      { jobId: "other" },
      { executionSessionId: "other" },
      { executionSessionId: undefined },
      { resultMessageId: "different" },
    ]) {
      a.confirmCommitted({ ...info, syncedThroughTurnSeq: 9, ...change });
      expect(table()).toBe(before);
    }
    await a.shutdown();
    const old = JSON.parse(table()),
      pair = old.sessions["c\nmember"].absorbed[0];
    delete pair.jobId;
    delete pair.executionSessionId;
    delete pair.resultMessageId;
    await writeFile(join(home, "acp-sessions.json"), JSON.stringify(old));
    const legacy = table(),
      restored = adapter();
    restored.confirmCommitted({ ...info, providerSessionId: id, syncedThroughTurnSeq: 9 });
    expect(table()).toBe(legacy);
    // Legacy row is still loadable: ID proof lacks reply; full-body reconciliation can resume.
    const { job, fetchFullHistory } = attempt(id, []);
    expect(await restored.start(job).completion).toMatchObject({
      sessionOutcome: { adapter_start_form: "resumed" },
    });
    expect(fetchFullHistory).toHaveBeenCalledTimes(1);
  });

  it("fills a late bound pair without regressing the head and rejects equal-position conflicts atomically", async () => {
    const a = adapter(),
      first = input();
    first.claim.session_plan.execution_session_id = info.executionSessionId;
    expect(await a.start(first).completion).toMatchObject({ kind: "completed" });
    const second = input(true);
    second.claim.session_plan.execution_session_id = "g2";
    expect(await a.start(second).completion).toMatchObject({
      sessionOutcome: { adapter_start_form: "continued" },
    });
    const newest = {
      ...info,
      jobId: "j2",
      executionSessionId: "g2",
      requestMessageId: "m2",
      resultMessageId: "a2",
      syncedThroughTurnSeq: 4,
      syncedThroughServerSeq: 1,
      syncedHistoryFingerprint: "2".repeat(64),
    };
    a.confirmCommitted(newest);
    const before = table();
    a.confirmCommitted({ ...info, syncedThroughTurnSeq: 4, syncedThroughServerSeq: 1 });
    expect(table()).toBe(before);
    a.confirmCommitted(info);
    expect(stored()).toMatchObject({
      absorbed: [{ resultMessageId: "a1" }, { resultMessageId: "a2" }],
      syncedThroughTurnSeq: 4,
      syncedThroughServerSeq: 1,
      syncedFingerprint: newest.syncedHistoryFingerprint,
    });
    const filled = table();
    a.confirmCommitted(info);
    a.confirmCommitted(newest);
    expect(table()).toBe(filled);
    a.confirmCommitted({
      ...newest,
      syncedThroughServerSeq: 2,
      syncedHistoryFingerprint: "3".repeat(64),
    });
    expect(stored()).toMatchObject({
      syncedThroughTurnSeq: 4,
      syncedThroughServerSeq: 2,
      syncedFingerprint: "3".repeat(64),
    });
    const advanced = table();
    a.confirmCommitted(newest);
    expect(table()).toBe(advanced);
  });

  it("a single oversized unsent entry still fails the ordinary pre-send byte measurement", async () => {
    const a = adapter("normal", { limits: { historyBytes: 300 } });
    const id = await seed(a);
    const { job, fetchFullHistory } = attempt(id, [ext("big", 0, "z".repeat(1000))]);
    const before = table();
    const outcome = await a.start(job).completion;
    expect(outcome).toMatchObject({ kind: "failed", sessionDirty: false });
    if (outcome.kind !== "failed") throw Error("expected size failure");
    expect(outcome.errorMessage).not.toContain("required_history_dropped");
    expect(calls("session/prompt")).toHaveLength(1);
    expect(fetchFullHistory).not.toHaveBeenCalled();
    expect(table()).toBe(before);
  });

  it("cancel while fetching at the delegation gate cannot start a later child", async () => {
    const { job, full, fetchFullHistory } = attempt("provider", [ext("x", 0)]);
    job.claim.job.job_type = "organize";
    let release!: (r: FetchResult) => void;
    fetchFullHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const h = adapter().start(job);
    expect(await h.stop(1, 1)).toBe("exited");
    release({ kind: "ok", entries: full });
    expect(await h.completion).toMatchObject({
      errorCode: "EXECUTION_STOPPED",
      sessionDirty: false,
    });
    expect(calls("print")).toHaveLength(0);
  });
});

describe("NA: generation proof and callback windows", () => {
  const row = () =>
    JSON.parse(readFileSync(join(home, "acp-sessions.json"), "utf8")).sessions["c\nmember"];
  async function receipt(first: ExecutionInput, resultId: string, body: string) {
    const { job, confirmed_history: history } = first.claim;
    const tail = history.at(-1)!;
    const fingerprint = await extendHistoryFingerprint("", [
      ...history.map((e) => ({
        ...e,
        delivery_status: e.sender_type === "user" ? ("accepted" as const) : ("completed" as const),
      })),
      {
        id: resultId,
        turn_seq: tail.turn_seq,
        sender_type: "ai_member",
        sender_member_id: job.target_member_id,
        delivery_status: "completed",
        content_md: body,
      },
    ]);
    return {
      jobId: first.jobId,
      requestMessageId: job.message_id,
      resultMessageId: resultId,
      ...(first.claim.session_plan.execution_session_id
        ? { executionSessionId: first.claim.session_plan.execution_session_id }
        : {}),
      syncedHistoryFingerprint: fingerprint,
      syncedThroughTurnSeq: tail.turn_seq,
      syncedThroughServerSeq: tail.server_seq + 1,
    };
  }
  async function compact(
    a: GeminiAcpAdapter,
    last: Awaited<ReturnType<typeof receipt>>,
    ids: string[],
    effort = "high",
  ) {
    const current = input(true),
      x = entry("x3", 8, "new base", "other"),
      m = entry("m3", 9);
    current.jobId = current.claim.job.id = "j3";
    current.claim.job.message_id = m.id;
    current.claim.job.turn_seq = m.turn_seq;
    current.claim.job.effective_effort = effort;
    current.claim.confirmed_history = [x, m];
    current.claim.session_plan = {
      mode: "reuse_provider_session",
      provider_session_id: row().sessionId,
      execution_session_id: "e3",
      history_transfer: {
        mode: "delta_verified",
        synced_fingerprint: last.syncedHistoryFingerprint,
        synced_through_turn_seq: last.syncedThroughTurnSeq,
        synced_through_server_seq: last.syncedThroughServerSeq,
        base_fingerprint: await extendHistoryFingerprint(last.syncedHistoryFingerprint, [
          { ...x, delivery_status: "completed" },
        ]),
        delta_entry_count: 1,
        full_entry_count: ids.length + 1,
        base_entry_ids: [...ids, x.id],
      },
    };
    let fetches = 0;
    const job = {
      ...current,
      contextFetch: {
        fetchFullHistory: async () => {
          fetches++;
          throw Error("unexpected full fetch");
        },
      },
    };
    const out = await a.start(job).completion;
    assert.equal(fetches, 0);
    assert.equal(out.kind, "completed");
    if (out.kind === "completed") assert.equal(out.sessionOutcome?.adapter_start_form, "continued");
  }

  it("accepts the normal null-ID fresh proof but not a divergent hash, position or one-sided ID", async () => {
    const a = adapter(),
      first = input();
    assert.equal(first.claim.session_plan.execution_session_id, null);
    const out = await a.start(first).completion;
    if (out.kind !== "completed") throw Error("fresh generation failed");
    const info = await receipt(first, "a1", out.contentMd);
    for (const wrong of [
      { ...info, syncedHistoryFingerprint: "f".repeat(64) },
      { ...info, syncedThroughTurnSeq: 123 },
      { ...info, executionSessionId: "invented" },
    ]) {
      await a.confirmCommitted(wrong);
      assert.equal(row().absorbed[0].resultMessageId, undefined);
      assert.equal(row().syncedFingerprint, undefined);
    }
    await a.confirmCommitted(info);
    assert.equal(row().absorbed[0].resultMessageId, "a1");
    assert.equal(row().syncedFingerprint, info.syncedHistoryFingerprint);
    await compact(a, info, ["prior", "m1", "a1"]);
  });

  for (const phase of ["prepare", "generate"] as const)
    for (const identified of [false, true]) {
      it(`preserves A during B ${phase} (explicit generation: ${identified}) and accepts C without fetching`, async () => {
        const a = adapter(),
          first = input();
        first.claim.session_plan.execution_session_id = identified ? "e1" : null;
        const out = await a.start(first).completion;
        if (out.kind !== "completed") throw Error("A failed");
        const old = await receipt(first, "a1", out.contentMd);
        const b = input(true);
        b.claim.session_plan = {
          mode: "reuse_provider_session",
          provider_session_id: row().sessionId,
          execution_session_id: "e2",
        };
        // The reply shares the originating turn, but has its own increasing server sequence.
        b.claim.confirmed_history[2] = {
          ...entry("a1", 2, out.contentMd, "member"),
          server_seq: 3,
        };
        b.claim.job.effective_effort = "low"; // causes real configure await in B
        const target = phase === "prepare" ? "session/set_config_option" : "session/prompt";
        const send = AcpHost.prototype.send;
        let intercepted = false;
        AcpHost.prototype.send = async function (this: AcpHost, frame, timeout) {
          if (!intercepted && JSON.parse(frame.json).method === target) {
            intercepted = true;
            await a.confirmCommitted(old);
          }
          return send.call(this, frame, timeout);
        };
        try {
          const second = await a.start(b).completion;
          assert.equal(intercepted, true);
          if (second.kind !== "completed") throw Error("B failed");
          assert.equal(row().absorbed[0].resultMessageId, "a1");
          assert.equal(row().syncedFingerprint, old.syncedHistoryFingerprint);
          const latest = await receipt(b, "a2", second.contentMd);
          await a.confirmCommitted({ ...latest, executionSessionId: undefined });
          assert.equal(row().absorbed[1].resultMessageId, undefined);
          await a.confirmCommitted(latest);
          assert.deepEqual(
            row().absorbed.map((p: { resultMessageId?: string }) => p.resultMessageId),
            ["a1", "a2"],
          );
          assert.equal(row().syncedFingerprint, latest.syncedHistoryFingerprint);
          await compact(a, latest, ["prior", "m1", "a1", "m2", "a2"], "low");
        } finally {
          AcpHost.prototype.send = send;
        }
      });
    }

  describe("N2A: detached notification persistence", () => {
    for (const [failAt, title] of [
      [0, "saves B and confirms both prior pairs"],
      [1, "discards B's session if its own save fails"],
      [2, "keeps B completed and processes the next notice if A's save fails"],
    ] as const) {
      it(title, async () => {
        const a = adapter(),
          first = input();
        const one = await a.start(first).completion;
        assert.equal(one.kind, "completed");
        const noticeA = await receipt(first, "a1", one.contentMd);
        // Two earlier jobs on the same session, both still awaiting their completion receipts.
        const other = input(true);
        other.claim.session_plan = {
          mode: "reuse_provider_session",
          provider_session_id: row().sessionId,
          execution_session_id: "e2",
        };
        other.claim.confirmed_history[2] = {
          ...entry("a1", 2, one.contentMd, "member"),
          server_seq: 3,
        };
        const two = await a.start(other).completion;
        assert.equal(two.kind, "completed");
        const noticeOther = await receipt(other, "a2", two.contentMd);
        const b = input(true);
        b.jobId = b.claim.job.id = "j3";
        b.claim.job.message_id = "m3";
        b.claim.job.turn_seq = 6;
        b.claim.confirmed_history = [
          ...other.claim.confirmed_history,
          { ...entry("a2", 4, two.contentMd, "member"), server_seq: 5 },
          entry("m3", 6),
        ];
        b.claim.session_plan = { ...other.claim.session_plan, execution_session_id: "e3" };

        let armed = false,
          writes = 0,
          prompts = 0;
        const send = AcpHost.prototype.send,
          write = acpRuntime.writeJsonRecordSync;
        const table = join(home, "acp-sessions.json");
        const disk = vi
          .spyOn(acpRuntime, "writeJsonRecordSync")
          .mockImplementation((path, value) => {
            // Count only session-table writes after detach: B, A, then the other receipt.
            if (armed && path === table && ++writes === failAt)
              throw Error("injected table write failure");
            return write(path, value);
          });
        const dispatch = vi.spyOn(AcpHost.prototype, "send").mockImplementation(async function (
          this: AcpHost,
          frame,
          timeout,
        ) {
          if (JSON.parse(frame.json).method === "session/prompt") {
            prompts++;
            await a.confirmCommitted(noticeA);
            await a.confirmCommitted(noticeOther);
            armed = true;
          }
          return send.call(this, frame, timeout);
        });
        try {
          const result = await a.start(b).completion;
          expect(result).toMatchObject({
            kind: "completed",
            contentMd: "答え\n",
            partialContentMd: "答え\n",
            sessionOutcome: { adapter_start_form: "continued" },
          });
          expect(prompts).toBe(1);
          expect(calls("session/prompt")).toHaveLength(3);
          expect(calls("print")).toHaveLength(0);
          expect(writes).toBe(failAt === 1 ? 1 : 3);
          if (failAt === 1) {
            expect(row()).toBeUndefined();
          } else {
            const saved = row();
            expect(
              saved.absorbed.map((p: { resultMessageId?: string }) => p.resultMessageId),
            ).toEqual([failAt === 2 ? undefined : "a1", "a2", undefined]);
            expect(saved.absorbed[2]).toMatchObject({
              jobId: "j3",
              messageId: "m3",
              responseMd: "答え\n",
            });
            expect(saved.syncedFingerprint).toBe(noticeOther.syncedHistoryFingerprint);
          }
        } finally {
          dispatch.mockRestore();
          disk.mockRestore();
        }
        if (failAt === 1) {
          const next = input(true);
          next.jobId = next.claim.job.id = "j4";
          next.claim.job.message_id = "m4";
          next.claim.job.turn_seq = 8;
          next.claim.session_plan = { ...b.claim.session_plan, execution_session_id: "e4" };
          next.claim.confirmed_history = [
            ...b.claim.confirmed_history,
            { ...entry("a3", 6, "答え\n", "member"), server_seq: 7 },
            entry("m4", 8),
          ];
          expect(await a.start(next).completion).toMatchObject({
            kind: "completed",
            sessionOutcome: {
              adapter_start_form: "fresh",
              adapter_start_reason: "no_record",
              mode: "fresh_with_history",
            },
          });
          expect(row().creationPriorIds).toEqual(
            next.claim.confirmed_history.slice(0, -1).map((e) => e.id),
          );
        }
      });
    }
  });
});
