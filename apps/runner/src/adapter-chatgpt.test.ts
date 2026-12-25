import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHATGPT_HISTORY_LIMIT_TOKENS,
  CHATGPT_TOTAL_BUDGET_TOKENS,
  type ChatGptMessage,
  ChatGptPlanAdapter,
  capChatGptHistoryMessages,
  estimateChatGptTokens,
} from "./adapter-chatgpt";
import { type ChatGptErrorAtoms, formatFailureDiagnostic } from "./adapter-runtime";
import { loadConfig, PROXY_ENV_KEYS, resolveAdapterConfig } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse } from "./worker-api";

type CapturedChatGptInvocation = {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  filesInCwd: string[];
  messages: Array<{ role: string; content: string }> | null;
  messagesMode: number | null;
  instructions: string | null;
  instructionsMode: number | null;
};

async function createStubChatGpt(
  dir: string,
  capturePath: string,
  scriptBody: string,
): Promise<string> {
  const binPath = join(dir, "stub-chatgpt-plan");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const cwd = process.cwd();
const filesInCwd = fs.readdirSync(cwd).sort();
const getOpt = (flag) => {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
};
const messagesPath = getOpt("--messages-file");
const instructionsPath = getOpt("--instructions-file");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv,
  cwd,
  env: process.env,
  filesInCwd,
  messages: messagesPath && fs.existsSync(messagesPath)
    ? JSON.parse(fs.readFileSync(messagesPath, "utf8"))
    : null,
  messagesMode: messagesPath && fs.existsSync(messagesPath)
    ? fs.statSync(messagesPath).mode & 0o777
    : null,
  instructions: instructionsPath && fs.existsSync(instructionsPath)
    ? fs.readFileSync(instructionsPath, "utf8")
    : null,
  instructionsMode: instructionsPath && fs.existsSync(instructionsPath)
    ? fs.statSync(instructionsPath).mode & 0o777
    : null,
}));
${scriptBody}
`;
  await writeFile(binPath, script, { mode: 0o700 });
  await chmod(binPath, 0o700);
  return binPath;
}

function makeClaim(overrides?: {
  history?: ClaimResponse["confirmed_history"];
  customPrompt?: string | null;
  effectiveModel?: string | null;
  effectiveEffort?: string | null;
  messageId?: string;
  auxiliaryContext?: ClaimResponse["auxiliary_context"];
}): ClaimResponse {
  return {
    ...(overrides?.auxiliaryContext !== undefined
      ? { auxiliary_context: overrides.auxiliaryContext }
      : {}),
    job: {
      id: "job-cg1",
      conversation_id: "conv-cg1",
      message_id: overrides?.messageId ?? "msg-3",
      provider_id: "chatgpt_plan",
      provider_key: "chatgpt_plan",
      target_member_id: "member-cg1",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model:
        overrides?.effectiveModel !== undefined ? overrides.effectiveModel : "gpt-6.1-sol",
      effective_effort:
        overrides?.effectiveEffort !== undefined ? overrides.effectiveEffort : "medium",
      effective_custom_prompt:
        overrides?.customPrompt !== undefined
          ? overrides.customPrompt
          : "You are a concise reviewer.",
      effective_config_hash: "cfg-hash-cg1",
      turn_seq: 3,
    },
    lease_token: "lease-cg1",
    attempt_generation: 1,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    session_plan: {
      mode: "client_history_replay",
      provider_session_id: "should-never-be-reused",
      execution_session_id: null,
    },
    confirmed_history: overrides?.history ?? [
      {
        id: "msg-1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "First user turn",
      },
      {
        id: "msg-2",
        turn_seq: 2,
        server_seq: 2,
        sender_type: "ai_member",
        sender_member_id: "member-cg1",
        content_md: "First assistant reply",
      },
      {
        id: "msg-3",
        turn_seq: 3,
        server_seq: 3,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Current user question",
      },
    ],
  };
}

describe("ChatGptPlanAdapter", () => {
  it("builds messages-file with roles and inline docs, stages read-only instructions-file, isolates env, and returns usage/response_model with null session id", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-adapter-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    const prevToken = process.env.RUNNER_AUTH_TOKEN;
    const prevCfId = process.env.CF_ACCESS_CLIENT_ID;
    const prevCfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    process.env.RUNNER_AUTH_TOKEN = "secret-runner-token";
    process.env.CF_ACCESS_CLIENT_ID = "secret-cf-id";
    process.env.CF_ACCESS_CLIENT_SECRET = "secret-cf-secret";

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({
          model: "gpt-6.1-sol",
          text: "Answer from ChatGPT",
          response_id: "resp_123",
          response_model: "gpt-6.1-sol-2026-11-01",
          usage: {
            input_tokens: 120,
            output_tokens: 45,
            total_tokens: 165,
            output_tokens_details: { reasoning_tokens: 12 },
          },
          response_effort: "medium",
        }));`,
      );

      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
        envExtras: [
          {
            key: "HTTPS_PROXY",
            value: "http://proxy.local:8080",
            reason: "egress_proxy",
            source: "runner_config",
          },
        ],
        documents: [
          {
            id: "doc-1",
            displayName: "Spec.md",
            contentMd: "Reference body text",
            version: "v2",
          },
        ],
      });

      const handle = adapter.start({
        jobId: "job-cg1",
        providerId: "chatgpt_plan",
        claim: makeClaim(),
      });
      const outcome = await handle.completion;

      expect(outcome.kind).toBe("completed");
      if (outcome.kind === "completed") {
        expect(outcome.contentMd).toBe("Answer from ChatGPT");
        expect(outcome.sessionOutcome).toEqual({
          mode: "client_history_replay",
          provider_session_id: null,
          actual_model: "gpt-6.1-sol-2026-11-01",
          usage: {
            input_tokens: 120,
            output_tokens: 45,
            thinking_tokens: 12,
            total_tokens: 165,
          },
        });
      }

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.argv[0]).toBe("ask");
      expect(captured.argv).toContain("--model");
      expect(captured.argv).toContain("gpt-6.1-sol");
      expect(captured.argv).toContain("--effort");
      expect(captured.argv).toContain("medium");
      expect(captured.argv).toContain("--instructions-file");
      expect(captured.argv).toContain("--messages-file");

      expect(captured.instructions).toBe("You are a concise reviewer.");
      expect(captured.instructionsMode).toBe(0o400);
      expect(captured.messagesMode).toBe(0o400);
      expect(captured.messages).toHaveLength(3);
      expect(captured.messages?.[0]).toEqual({ role: "user", content: "First user turn" });
      expect(captured.messages?.[1]).toEqual({
        role: "assistant",
        content: "First assistant reply",
      });
      expect(captured.messages?.[2]?.role).toBe("user");
      expect(captured.messages?.[2]?.content).toContain("Reference body text");
      expect(captured.messages?.[2]?.content).toContain("Current user question");

      expect(captured.env.HOME).toBe(providerHome);
      expect(captured.env.HTTPS_PROXY).toBe("http://proxy.local:8080");
      expect(captured.env.RUNNER_AUTH_TOKEN).toBeUndefined();
      expect(captured.env.CF_ACCESS_CLIENT_ID).toBeUndefined();
      expect(captured.env.CF_ACCESS_CLIENT_SECRET).toBeUndefined();

      expect(existsSync(captured.cwd)).toBe(false);
    } finally {
      if (prevToken === undefined) delete process.env.RUNNER_AUTH_TOKEN;
      else process.env.RUNNER_AUTH_TOKEN = prevToken;
      if (prevCfId === undefined) delete process.env.CF_ACCESS_CLIENT_ID;
      else process.env.CF_ACCESS_CLIENT_ID = prevCfId;
      if (prevCfSecret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET;
      else process.env.CF_ACCESS_CLIENT_SECRET = prevCfSecret;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits --effort when effective_effort is null and fails before launch when effective_model is null or empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-model-effort-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      for (const badModel of [null, "", "   "]) {
        const handle = adapter.start({
          jobId: "job-cg-nomodel",
          providerId: "chatgpt_plan",
          claim: makeClaim({ effectiveModel: badModel }),
        });
        const outcome = await handle.completion;
        expect(handle.pid).toBeUndefined();
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.errorMessage).toContain("effective_model_missing");
        }
      }
      expect(existsSync(capturePath)).toBe(false);

      const okHandle = adapter.start({
        jobId: "job-cg-noeffort",
        providerId: "chatgpt_plan",
        claim: makeClaim({ effectiveEffort: null, customPrompt: null }),
      });
      const okOutcome = await okHandle.completion;
      expect(okOutcome.kind).toBe("completed");
      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.argv).not.toContain("--effort");
      expect(captured.argv).not.toContain("--instructions-file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces conservative UTF-8 byte token limits at 16,384 history and 32,768 total boundaries without launching CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-limits-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    // 日本語 1 文字は UTF-8 で 3 バイトとして計上され、過小評価にならないことを明示確認する。
    expect(estimateChatGptTokens("あ")).toBe(3);

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      // 履歴ちょうど 16,384 -> 起動成功
      const exactHistory = "h".repeat(CHATGPT_HISTORY_LIMIT_TOKENS);
      const exactHistoryHandle = adapter.start({
        jobId: "job-cg-h-ok",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-2",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: exactHistory,
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "user",
              sender_member_id: null,
              content_md: "hi",
            },
          ],
        }),
      });
      expect((await exactHistoryHandle.completion).kind).toBe("completed");
      await rm(capturePath, { force: true });

      // 履歴 16,385 -> 未起動 SESSION_UNRESUMABLE (unit: input_tokens)
      const overHistoryHandle = adapter.start({
        jobId: "job-cg-h-over",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-2",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "h".repeat(CHATGPT_HISTORY_LIMIT_TOKENS + 1),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "user",
              sender_member_id: null,
              content_md: "hi",
            },
          ],
        }),
      });
      const overHistoryOutcome = await overHistoryHandle.completion;
      expect(overHistoryHandle.pid).toBeUndefined();
      expect(existsSync(capturePath)).toBe(false);
      expect(overHistoryOutcome.kind).toBe("failed");
      if (overHistoryOutcome.kind === "failed") {
        expect(overHistoryOutcome.errorCode).toBe("SESSION_UNRESUMABLE");
        const diag = JSON.parse(overHistoryOutcome.errorMessage ?? "{}") as {
          measurement?: { category: string; unit: string; measured: number; limit: number };
        };
        expect(diag.measurement).toEqual({
          category: "history_reconstruction",
          unit: "input_tokens",
          measured: CHATGPT_HISTORY_LIMIT_TOKENS + 1,
          limit: CHATGPT_HISTORY_LIMIT_TOKENS,
          breakdown: {
            history: CHATGPT_HISTORY_LIMIT_TOKENS + 1,
            auxiliary: 0,
            limit: CHATGPT_HISTORY_LIMIT_TOKENS,
            unit: "input_tokens",
          },
        });
      }

      // 全体予算ちょうど 32,768 (instructions 10,000 + history 10,000 + current 12,768) -> 起動成功
      const exactTotalHandle = adapter.start({
        jobId: "job-cg-t-ok",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: "i".repeat(10_000),
          messageId: "msg-2",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "h".repeat(10_000),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "user",
              sender_member_id: null,
              content_md: "c".repeat(CHATGPT_TOTAL_BUDGET_TOKENS - 20_000),
            },
          ],
        }),
      });
      expect((await exactTotalHandle.completion).kind).toBe("completed");
      await rm(capturePath, { force: true });

      // 全体予算 32,769 -> 未起動 INPUT_LIMIT_EXCEEDED (unit: input_tokens)
      const overTotalHandle = adapter.start({
        jobId: "job-cg-t-over",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: "i".repeat(10_000),
          messageId: "msg-2",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "h".repeat(10_000),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "user",
              sender_member_id: null,
              content_md: "c".repeat(CHATGPT_TOTAL_BUDGET_TOKENS - 20_000 + 1),
            },
          ],
        }),
      });
      const overTotalOutcome = await overTotalHandle.completion;
      expect(overTotalHandle.pid).toBeUndefined();
      expect(existsSync(capturePath)).toBe(false);
      expect(overTotalOutcome.kind).toBe("failed");
      if (overTotalOutcome.kind === "failed") {
        expect(overTotalOutcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
        const diag = JSON.parse(overTotalOutcome.errorMessage ?? "{}") as {
          measurement?: { category: string; unit: string; measured: number; limit: number };
        };
        expect(diag.measurement).toEqual({
          category: "total_budget",
          unit: "input_tokens",
          measured: CHATGPT_TOTAL_BUDGET_TOKENS + 1,
          limit: CHATGPT_TOTAL_BUDGET_TOKENS,
          breakdown: {
            history: 10_000,
            auxiliary: 0,
            limit: CHATGPT_TOTAL_BUDGET_TOKENS,
            unit: "input_tokens",
          },
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("caps oversized prior history by dropping the oldest entries whole and launching with a visible omission marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-cap-one-drop-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      // 先行履歴 3 件 × 8,000 = 24,000（上限 16,384 超）。
      // 1 件落とすと 16,000 + マーカー 34 = 16,034 で収まる。
      const handle = adapter.start({
        jobId: "job-cg-cap-1",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-4",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "a".repeat(8_000),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "ai_member",
              sender_member_id: "member-cg1",
              content_md: "b".repeat(8_000),
            },
            {
              id: "msg-3",
              turn_seq: 3,
              server_seq: 3,
              sender_type: "user",
              sender_member_id: null,
              content_md: "c".repeat(8_000),
            },
            {
              id: "msg-4",
              turn_seq: 4,
              server_seq: 4,
              sender_type: "user",
              sender_member_id: null,
              content_md: "now",
            },
          ],
        }),
      });
      const outcome = await handle.completion;
      expect(outcome.kind).toBe("completed");

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.messages).toHaveLength(4);
      expect(captured.messages?.[0]).toEqual({
        role: "system",
        content: "[older history omitted: 1 entries]",
      });
      expect(captured.messages?.[1]?.content).toBe("b".repeat(8_000));
      expect(captured.messages?.[2]?.content).toBe("c".repeat(8_000));
      expect(captured.messages?.[3]?.content).toBe("now");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drops as many oldest entries as needed when one drop is still too large", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-cap-two-drops-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      // 先行履歴 4 件 × 6,000 = 24,000。1 件落としでは 18,000 + マーカー > 上限、
      // 2 件落としで 12,000 + マーカー ≤ 上限。
      const handle = adapter.start({
        jobId: "job-cg-cap-2",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-5",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "a".repeat(6_000),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "ai_member",
              sender_member_id: "member-cg1",
              content_md: "b".repeat(6_000),
            },
            {
              id: "msg-3",
              turn_seq: 3,
              server_seq: 3,
              sender_type: "user",
              sender_member_id: null,
              content_md: "c".repeat(6_000),
            },
            {
              id: "msg-4",
              turn_seq: 4,
              server_seq: 4,
              sender_type: "ai_member",
              sender_member_id: "member-cg1",
              content_md: "d".repeat(6_000),
            },
            {
              id: "msg-5",
              turn_seq: 5,
              server_seq: 5,
              sender_type: "user",
              sender_member_id: null,
              content_md: "now",
            },
          ],
        }),
      });
      const outcome = await handle.completion;
      expect(outcome.kind).toBe("completed");

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.messages).toHaveLength(4);
      expect(captured.messages?.[0]).toEqual({
        role: "system",
        content: "[older history omitted: 2 entries]",
      });
      expect(captured.messages?.[1]?.content).toBe("c".repeat(6_000));
      expect(captured.messages?.[2]?.content).toBe("d".repeat(6_000));
      expect(captured.messages?.[3]?.content).toBe("now");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("counts the auxiliary context against the same history limit when capping the replayed history", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-cap-aux-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      // 履歴単体（7,000 × 2 = 14,000）は上限内だが、補助コンテキストを合算すると超えるため
      // 1 件だけ落とされる。
      const handle = adapter.start({
        jobId: "job-cg-cap-aux",
        providerId: "chatgpt_plan",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-3",
          auxiliaryContext: {
            root_message: {
              id: "root-1",
              sender_type: "user",
              sender_member_id: null,
              content_md: "x".repeat(4_000),
            },
          },
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "a".repeat(7_000),
            },
            {
              id: "msg-2",
              turn_seq: 2,
              server_seq: 2,
              sender_type: "ai_member",
              sender_member_id: "member-cg1",
              content_md: "b".repeat(7_000),
            },
            {
              id: "msg-3",
              turn_seq: 3,
              server_seq: 3,
              sender_type: "user",
              sender_member_id: null,
              content_md: "now",
            },
          ],
        }),
      });
      const outcome = await handle.completion;
      expect(outcome.kind).toBe("completed");

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.messages).toHaveLength(4);
      expect(captured.messages?.[0]).toEqual({
        role: "system",
        content: "[older history omitted: 1 entries]",
      });
      expect(captured.messages?.[1]?.content).toBe("b".repeat(7_000));
      expect(captured.messages?.[2]?.role).toBe("user");
      expect(captured.messages?.[2]?.content).toContain("x".repeat(4_000));
      expect(captured.messages?.[2]?.content).toContain("Auxiliary Context");
      expect(captured.messages?.[3]?.content).toBe("now");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves under-limit history byte-identical and adds no omission marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-cap-under-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `console.log(JSON.stringify({ text: "ok", response_model: "gpt-6.1-sol", usage: null }));`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 10_000,
      });

      const handle = adapter.start({
        jobId: "job-cg-cap-under",
        providerId: "chatgpt_plan",
        claim: makeClaim(),
      });
      const outcome = await handle.completion;
      expect(outcome.kind).toBe("completed");

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedChatGptInvocation;
      expect(captured.messages).toHaveLength(3);
      expect(
        captured.messages?.some((message) => message.content.startsWith("[older history omitted:")),
      ).toBe(false);
      expect(captured.messages?.[0]).toEqual({ role: "user", content: "First user turn" });
      expect(captured.messages?.[1]).toEqual({
        role: "assistant",
        content: "First assistant reply",
      });
      expect(captured.messages?.[2]?.content).toBe("Current user question");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies HTTP 400, auth required, rate limited, and invalid/empty responses without leaking raw stderr", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-errors-test-"));
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    const cases = [
      {
        name: "http-400",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from /responses: SECRET_BODY_400" })); process.exit(1);`,
        expectedCode: "PROVIDER_CONFIG_INVALID",
        forbiddenText: "SECRET_BODY_400",
      },
      {
        name: "http-400-body-mentions-oauth-token",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from /responses: prompt mentions oauth/token SECRET_BODY_OAUTH_400" })); process.exit(1);`,
        expectedCode: "PROVIDER_CONFIG_INVALID",
        forbiddenText: "SECRET_BODY_OAUTH_400",
      },
      {
        name: "http-500-body-mentions-oauth-token",
        script: `console.error(JSON.stringify({ error: "HTTP 500 from /responses: upstream saw https://auth.openai.com/oauth/token SECRET_BODY_OAUTH_500" })); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "provider_unavailable",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "SECRET_BODY_OAUTH_500",
      },
      {
        name: "http-400-oauth-token",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from https://auth.openai.com/oauth/token: invalid_grant SECRET_OAUTH_400" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        forbiddenText: "SECRET_OAUTH_400",
      },
      {
        name: "http-500-oauth-token",
        script: `console.error(JSON.stringify({ error: "HTTP 500 from /oauth/token: SECRET_OAUTH_500" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        forbiddenText: "SECRET_OAUTH_500",
      },
      {
        name: "helper-token-endpoint-invalid-grant",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from token endpoint: {\\"error\\": \\"invalid_grant\\"}" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "invalid_grant",
      },
      {
        name: "helper-token-endpoint-invalid-grant-extra-description",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from token endpoint: {\\"error\\":\\"invalid_grant\\",\\"error_description\\":\\"SYNTHETIC_TOKEN_ENDPOINT_DETAIL\\"}" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "SYNTHETIC_TOKEN_ENDPOINT_DETAIL",
      },
      {
        name: "http-400-body-mentions-helper-token-endpoint-invalid-grant",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from /responses: diagnostic mentions HTTP 400 from token endpoint: {\\"error\\": \\"invalid_grant\\"} SYNTHETIC_RESPONSE_BODY" })); process.exit(1);`,
        expectedCode: "PROVIDER_CONFIG_INVALID",
        expectedReason: "provider_bad_request",
        expectedProviderStatus: "HTTP_400",
        forbiddenText: "SYNTHETIC_RESPONSE_BODY",
      },
      {
        name: "helper-token-endpoint-400-other-code",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from token endpoint: {\\"error\\":\\"invalid_request\\",\\"error_description\\":\\"invalid_grant is not the cause SYNTHETIC_OTHER_CODE\\"}" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "SYNTHETIC_OTHER_CODE",
      },
      {
        name: "helper-token-endpoint-400-nested-code",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from token endpoint: {\\"detail\\":{\\"error\\":\\"invalid_grant\\",\\"text\\":\\"SYNTHETIC_NESTED_DETAIL\\"}}" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "SYNTHETIC_NESTED_DETAIL",
      },
      {
        name: "helper-token-endpoint-400-incomplete-json",
        script: `console.error(JSON.stringify({ error: "HTTP 400 from token endpoint: {\\"error\\":\\"invalid_grant\\",\\"error_description\\":\\"SYNTHETIC_INCOMPLETE_BODY" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "SYNTHETIC_INCOMPLETE_BODY",
      },
      {
        name: "unstructured-token-endpoint-like-stderr",
        script: `console.error("HTTP 400 from token endpoint: {\\"error\\": \\"invalid_grant\\", \\"error_description\\": \\"SYNTHETIC_RAW_STDERR\\"}"); process.exit(1);`,
        expectedCode: "PROVIDER_CONFIG_INVALID",
        expectedReason: "provider_bad_request",
        expectedProviderStatus: "HTTP_400",
        forbiddenText: "SYNTHETIC_RAW_STDERR",
      },
      ...[
        ["token-denied", "HTTP 403 from token endpoint: example"],
        ["refresh-missing", "refresh response missing access_token: example"],
        ["response-missing", "token response missing access_token: example"],
      ].map(([name, message]) => ({
        name: String(name),
        script: `console.error(${JSON.stringify(JSON.stringify({ error: message }))}); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        expectedReason: "auth_required",
        expectedProviderStatus: "AUTH_REQUIRED",
        forbiddenText: "example",
      })),
      {
        name: "token-rate-limit-reclassified",
        script: `console.error(${JSON.stringify(JSON.stringify({ error: "HTTP 429 from token endpoint: synthetic" }))}); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "auth_refresh_failed",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "synthetic",
      },
      {
        name: "token-outage-reclassified",
        script: `console.error(${JSON.stringify(JSON.stringify({ error: "HTTP 503 from token endpoint: synthetic" }))}); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "auth_refresh_failed",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "synthetic",
      },
      {
        name: "token-500-reclassified",
        script: `console.error(${JSON.stringify(JSON.stringify({ error: "HTTP 500 from token endpoint: synthetic" }))}); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "auth_refresh_failed",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "synthetic",
      },
      {
        name: "network-error-reclassified",
        script: `console.error(${JSON.stringify(JSON.stringify({ error: "request failed: synthetic" }))}); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "network_error",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "synthetic",
      },
      {
        name: "http-502-models-full-targeting",
        script: `console.error(${JSON.stringify(JSON.stringify({ error: "HTTP 502 from /models: synthetic" }))}); process.exit(1);`,
        expectedCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        expectedReason: "provider_unavailable",
        expectedProviderStatus: "TEMPORARILY_UNAVAILABLE",
        forbiddenText: "synthetic",
      },
      ...[
        [
          "token-service-not-retried",
          'HTTP 400 from token endpoint: {"error":"server_error"}',
          "PROVIDER_CONFIG_INVALID",
        ],
        [
          "token-service-temporarily-unavailable-not-retried",
          'HTTP 400 from token endpoint: {"error":"temporarily_unavailable"}',
          "PROVIDER_CONFIG_INVALID",
        ],
      ].map(([name, message, expectedCode]) => ({
        name: String(name),
        script: `console.error(${JSON.stringify(JSON.stringify({ error: message }))}); process.exit(1);`,
        expectedCode: String(expectedCode),
        forbiddenText: "synthetic",
      })),
      {
        name: "http-401",
        script: `console.error(JSON.stringify({ error: "HTTP 401 from /responses: SECRET_TOKEN_401" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        forbiddenText: "SECRET_TOKEN_401",
      },
      {
        name: "refresh-needed",
        script: `console.error(JSON.stringify({ error: "no refresh token stored; re-authorization needed SECRET_AUTH" })); process.exit(1);`,
        expectedCode: "PROVIDER_AUTH_REQUIRED",
        forbiddenText: "SECRET_AUTH",
      },
      {
        name: "limit-exceeded",
        script: `console.error(JSON.stringify({ error: "利用上限に到達しました（subscription_sharing_usage_limit_exceeded）。SECRET_LIMIT" })); process.exit(1);`,
        expectedCode: "PROVIDER_RATE_LIMITED",
        forbiddenText: "SECRET_LIMIT",
      },
      {
        name: "limit-unavailable",
        script: `console.error(JSON.stringify({ error: "使用可否を一時的に確認できませんでした（subscription_sharing_usage_unavailable）。SECRET_UNAVAIL" })); process.exit(1);`,
        expectedCode: "PROVIDER_RATE_LIMITED",
        forbiddenText: "SECRET_UNAVAIL",
      },
      {
        name: "invalid-json",
        script: `console.log("not-json-at-all");`,
        expectedCode: "CLI_RESPONSE_INVALID",
        forbiddenText: "not-json-at-all",
      },
      {
        name: "empty-text",
        script: `console.log(JSON.stringify({ text: "   ", response_model: "gpt-6.1-sol", usage: null }));`,
        expectedCode: "CLI_RESPONSE_INVALID",
        forbiddenText: "gpt-6.1-sol",
      },
    ];

    try {
      for (const tc of cases) {
        const caseDir = join(root, tc.name);
        await mkdir(caseDir, { recursive: true });
        const binPath = await createStubChatGpt(caseDir, join(caseDir, "cap.json"), tc.script);
        const adapter = new ChatGptPlanAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 10_000,
        });
        const outcome = await adapter.start({
          jobId: `job-${tc.name}`,
          providerId: "chatgpt_plan",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe(tc.expectedCode);
          expect(outcome.errorMessage).not.toContain(tc.forbiddenText);
          if (tc.expectedReason !== undefined) {
            expect(JSON.parse(outcome.errorMessage ?? "{}")).toMatchObject({
              stage: "collect",
              reason: tc.expectedReason,
              provider_status: tc.expectedProviderStatus,
            });
          }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  function rawHttpErrorOfSize(totalWithNewline: number): string {
    const prefix = "HTTP 503 from https://api.openai.com/path: ";
    const overhead = JSON.stringify({ error: prefix }).length + 1; // console.error appends LF.
    const raw = JSON.stringify({ error: prefix + "x".repeat(totalWithNewline - overhead) });
    if (raw.length + 1 !== totalWithNewline) throw new Error("invalid stderr-size fixture");
    return raw;
  }

  it.each([
    {
      label: "complete-4095-with-lf",
      raw: rawHttpErrorOfSize(4095),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "provider_unavailable",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=http_error http_status=503 host=api.openai.com",
    },
    {
      label: "complete-4096-with-lf",
      raw: rawHttpErrorOfSize(4096),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "provider_unavailable",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: undefined,
    },
    {
      label: "urlopen-errno",
      raw: JSON.stringify({
        error: "request failed: <urlopen error [Errno 111] Connection refused SECRET_OS>",
      }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "network_error",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=urlopen_error errno=111 category=connection_refused",
    },
    {
      label: "http503",
      raw: JSON.stringify({
        error:
          "HTTP 503 from https://u:p@api.openai.com:8443/private/path?code=DUMMY_CODE#fragment: sk-test-secret Bearer DUMMY_BEARER refresh_token=DUMMY_REFRESH access_token=DUMMY_ACCESS test@example.invalid [Errno 111]",
      }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "provider_unavailable",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=http_error http_status=503 host=api.openai.com",
    },
    {
      label: "http401",
      raw: JSON.stringify({
        error: "HTTP 401 from https://auth.openai.com/session?code=DUMMY_CODE: SECRET_BODY",
      }),
      code: "PROVIDER_AUTH_REQUIRED",
      reason: "auth_required",
      provider: "AUTH_REQUIRED",
      summary: "type=http_error http_status=401 host=auth.openai.com",
    },
    {
      label: "unknown-free-text",
      raw: JSON.stringify({
        error:
          "SECRET_BODY sk-test-secret test@example.invalid: HTTP 503 from https://api.openai.com/x: note [Errno 111]",
      }),
      code: "CLI_RESPONSE_INVALID",
      reason: "non_zero_exit",
      provider: undefined,
      summary: undefined,
    },
    {
      label: "untrusted-host",
      raw: JSON.stringify({
        error:
          "HTTP 503 from https://api.openai.com.SECRET_HOST.invalid/x: https://api.openai.com/x [Errno 111]",
      }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "provider_unavailable",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=http_error http_status=503",
    },
    {
      label: "token-label-no-fabricated-host",
      raw: JSON.stringify({
        error:
          'HTTP 400 from token endpoint: {"error":"invalid_grant","url":"https://api.openai.com/secret"}',
      }),
      code: "PROVIDER_AUTH_REQUIRED",
      reason: "auth_required",
      provider: "AUTH_REQUIRED",
      summary: "type=http_error http_status=400",
    },
    {
      label: "unrecognized-errno",
      raw: JSON.stringify({
        error: "request failed: <urlopen error [Errno 789] note [Errno 111] SECRET_OS>",
      }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "network_error",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=urlopen_error",
    },
    {
      label: "truncated-envelope",
      raw: JSON.stringify({
        error: `HTTP 503 from https://api.openai.com/path: ${"x".repeat(5000)}`,
      }),
      code: "CLI_RESPONSE_INVALID",
      reason: "non_zero_exit",
      provider: undefined,
      summary: undefined,
    },
    {
      label: "tls-fixed-token",
      raw: JSON.stringify({
        error: "request failed: <urlopen error [SSL: CERTIFICATE_VERIFY_FAILED] SECRET_OS>",
      }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "network_error",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=tls_error",
    },
    {
      label: "dns-negative-errno",
      raw: JSON.stringify({ error: "request failed: <urlopen error [Errno -3] SECRET_OS>" }),
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "network_error",
      provider: "TEMPORARILY_UNAVAILABLE",
      summary: "type=urlopen_error errno=-3 category=dns_temporary",
    },
  ])("adds only safe bounded diagnostic atoms: $label", async (tc) => {
    const root = await mkdtemp(join(tmpdir(), "cg-diag-"));
    try {
      const providerHome = join(root, "home");
      await mkdir(providerHome);
      const binPath = await createStubChatGpt(
        root,
        join(root, "cap.json"),
        `console.error(${JSON.stringify(tc.raw)}); process.exitCode = 1;`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir: join(root, "trials"),
        timeoutMs: 10_000,
      });
      const outcome = await adapter.start({
        jobId: `job-${tc.label}`,
        providerId: "chatgpt_plan",
        claim: makeClaim(),
      }).completion;
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") throw new Error("expected failed outcome");
      expect(outcome.errorCode).toBe(tc.code);
      expect(outcome.sessionDirty).toBe(true);
      expect(outcome.outcomeUnknown).toBe(false);
      const msg = outcome.errorMessage ?? "";
      expect(msg.length).toBeLessThanOrEqual(500);
      // Complete object equality: no extra fields or fragments from stderr, including outside error_summary.
      expect(JSON.parse(msg)).toEqual({
        stage: "collect",
        reason: tc.reason,
        side_effect: "unknown",
        child: "exited",
        exit_code: 1,
        signal: null,
        ...(tc.provider ? { provider_status: tc.provider } : {}),
        ...(tc.summary ? { error_summary: tc.summary } : {}),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps classification but not diagnostic atoms on signal-only termination", async () => {
    const root = await mkdtemp(join(tmpdir(), "cg-signal-diag-"));
    try {
      const providerHome = join(root, "home");
      await mkdir(providerHome);
      const raw = JSON.stringify({ error: "HTTP 401 from https://api.openai.com/path: dummy" });
      const binPath = await createStubChatGpt(
        root,
        join(root, "cap.json"),
        // Synchronous write to the fixture's own stderr before terminating itself.
        `fs.writeSync(2, ${JSON.stringify(`${raw}\n`)}); process.kill(process.pid, "SIGTERM");`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir: join(root, "trials"),
        timeoutMs: 10_000,
      });
      const outcome = await adapter.start({
        jobId: "job-signal-diag",
        providerId: "chatgpt_plan",
        claim: makeClaim(),
      }).completion;
      if (outcome.kind !== "failed") throw new Error("expected signaled failure");
      expect(outcome.errorCode).toBe("PROVIDER_AUTH_REQUIRED");
      expect(outcome.sessionDirty).toBe(true);
      expect(outcome.outcomeUnknown).toBe(true);
      expect(outcome.partialContentMd).toBeNull();
      expect(JSON.parse(outcome.errorMessage ?? "")).toEqual({
        stage: "collect",
        reason: "auth_required",
        side_effect: "unknown",
        child: "exited",
        exit_code: null,
        signal: "SIGTERM",
        provider_status: "AUTH_REQUIRED",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fits maximal diagnostic atom combinations before the executor's 500-character cut", () => {
    const groups: ChatGptErrorAtoms[] = [
      ...[100, 400, 503, 599].flatMap((status) =>
        (["api.openai.com", "auth.openai.com"] as const).map((host) => ({
          kind: "http_error" as const,
          status,
          host,
        })),
      ),
      ...[-3, -2, 32, 101, 104, 110, 111, 113].flatMap((errno) =>
        (["urlopen_error", "os_error"] as const).map((kind) => ({ kind, errno })),
      ),
      { kind: "tls_error" },
      { kind: "timeout_error" },
      { kind: "auth_error" },
      { kind: "usage_limit" },
      { kind: "usage_unavailable" },
    ];
    for (const group of groups) {
      // Deliberate upper envelope, not a real exit/signal combination.
      const msg = formatFailureDiagnostic({
        stage: "collect",
        reason: "provider_bad_request",
        side_effect: "unknown",
        child: "exited",
        exit_code: -2147483648,
        signal: "S".repeat(64),
        provider_status: "AUTH_REQUIRED",
        chatgpt_error: group,
      });
      const summary = JSON.parse(msg.slice(0, 500)).error_summary;
      expect(typeof summary).toBe("string");
      expect(summary.length).toBeLessThanOrEqual(120);
      expect(msg.length).toBeLessThanOrEqual(500);
    }
    const base = {
      stage: "collect",
      reason: "x".repeat(355),
      side_effect: "unknown",
      child: "exited",
    } as const;
    const room = formatFailureDiagnostic(base);
    // Force just enough space for the baseline, but not for another property.
    const nearLimit = { ...base, reason: base.reason + "x".repeat(499 - room.length) };
    const bounded = formatFailureDiagnostic({ ...nearLimit, chatgpt_error: { kind: "tls_error" } });
    expect(bounded).toBe(formatFailureDiagnostic(nearLimit));
    expect(bounded.length).toBe(499);
    expect(JSON.parse(bounded)).not.toHaveProperty("error_summary");
  });

  it("escalates internal timeout from SIGTERM to SIGKILL when child ignores SIGTERM", async () => {
    const root = await mkdtemp(join(tmpdir(), "chatgpt-sigkill-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubChatGpt(
        root,
        capturePath,
        `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
      );
      const adapter = new ChatGptPlanAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 2_000,
        timeoutKillGraceMs: 100,
      });
      const outcome = await adapter.start({
        jobId: "job-cg-sigkill",
        providerId: "chatgpt_plan",
        claim: makeClaim(),
      }).completion;
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.errorCode).toBe("CLI_TIMEOUT");
        expect(outcome.errorMessage).toContain("execution_timeout");
        expect(outcome.errorMessage).toContain("SIGKILL");
        expect(outcome.sessionDirty).toBe(true);
        expect(outcome.outcomeUnknown).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("registers chatgpt_plan in createDefaultAdapters and resolves CHATGPT_PLAN_BIN to absolute path", () => {
    const config = loadConfig({
      WORKER_URL: "https://worker.example.com",
      RUNNER_AUTH_TOKEN: "tok",
      RUNNER_ID: "runner-1",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "./state",
      RUNNER_TMP_DIR: "./tmp",
      CHATGPT_PLAN_BIN: "./relative/chatgpt_plan.py",
      [PROXY_ENV_KEYS[0]]: "http://proxy.local:3128",
    });
    const resolved = resolveAdapterConfig(config);
    expect(resolved.chatgptPlanBin).toBe(resolve("./relative/chatgpt_plan.py"));

    const adapters = createDefaultAdapters(config);
    expect(adapters.has("chatgpt_plan")).toBe(true);
    expect(adapters.get("chatgpt_plan")?.providerId).toBe("chatgpt_plan");
  });

  const wrapperPath = process.env.CHATGPT_PLAN_BIN?.trim()
    ? resolve(process.env.CHATGPT_PLAN_BIN.trim())
    : resolve(
        process.env.HOME ?? "",
        "workspace",
        "custom-connectors",
        "custom.chatgpt-plan",
        "bin",
        "chatgpt_plan.py",
      );

  it.skipIf(!existsSync(wrapperPath))(
    "verifies chatgpt_plan.py --messages-file parsing and flock serialization without real tokens",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "chatgpt-wrapper-dry-test-"));

      try {
        const messagesFile = join(root, "messages.json");
        await writeFile(
          messagesFile,
          JSON.stringify([
            { role: "system", content: "System note" },
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there" },
            { role: "user", content: "Follow-up" },
          ]),
        );

        // Python のドライテスト：実トークン・実ネットワークは一切使わず、
        // load_messages_file / build_input_messages と token_write_lock + 同時 refresh の直列化を検証する。
        const pyTest = `
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
import time

spec = importlib.util.spec_from_file_location("chatgpt_plan", ${JSON.stringify(wrapperPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. --messages-file パースと input 構築
loaded = mod.load_messages_file(${JSON.stringify(messagesFile)})
built = mod.build_input_messages(messages=loaded)
assert len(built) == 4
assert built[0] == {"role": "system", "content": [{"type": "input_text", "text": "System note"}]}
assert built[2] == {"role": "assistant", "content": [{"type": "input_text", "text": "Hi there"}]}

# 2. 従来の単一プロンプト構築の後方互換
legacy = mod.build_input_messages(prompt="single prompt")
assert legacy == [{"role": "user", "content": [{"type": "input_text", "text": "single prompt"}]}]

# 3. token_write_lock (fcntl.flock) と同時 refresh の直列化確認（一時 state dir のみ使用）
state_dir = ${JSON.stringify(join(root, "state"))}
mod.STATE_DIR = state_dir
mod.TOKENS_PATH = os.path.join(state_dir, "tokens.json")
mod.LOCK_PATH = os.path.join(state_dir, "chatgpt-auth.lock")

mod.save_json(mod.TOKENS_PATH, {
    "access_token": "old_access",
    "refresh_token": "old_refresh",
    "client_id": "test_client",
    "expires_at": int(time.time()) - 10,
    "obtained_at": int(time.time()) - 3600,
})

http_calls = []
def fake_http_form(url, fields, timeout=60):
    http_calls.append(fields["refresh_token"])
    time.sleep(0.1)
    return 200, {
        "access_token": "new_access_1",
        "refresh_token": "new_refresh_1",
        "expires_in": 3600,
    }

mod.http_form = fake_http_form

with ThreadPoolExecutor(max_workers=2) as pool:
    futures = [
        pool.submit(mod.refresh, failed_access_token="old_access"),
        pool.submit(mod.refresh, failed_access_token="old_access"),
    ]
    results = [f.result() for f in futures]

assert len(results) == 2, f"expected 2 results, got {len(results)}"
assert len(http_calls) == 1, f"expected 1 refresh call, got {len(http_calls)}"
assert all(r["access_token"] == "new_access_1" for r in results)
assert os.path.exists(mod.LOCK_PATH)
assert os.path.getsize(mod.LOCK_PATH) == 0
print(json.dumps({"ok": True, "http_calls": len(http_calls)}))
`;

        const out = execFileSync("python3", ["-c", pyTest], { encoding: "utf8" });
        expect(JSON.parse(out)).toEqual({ ok: true, http_calls: 1 });

        const lockStat = await stat(join(root, "state", "chatgpt-auth.lock"));
        expect(lockStat.size).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("capChatGptHistoryMessages", () => {
  const entry = (content: string, role: ChatGptMessage["role"] = "user"): ChatGptMessage => ({
    role,
    content,
  });

  it("returns empty and under-limit histories unchanged with no omission marker", () => {
    expect(capChatGptHistoryMessages([], CHATGPT_HISTORY_LIMIT_TOKENS)).toEqual({
      messages: [],
      droppedCount: 0,
    });

    const underLimit = [entry("a".repeat(100)), entry("b".repeat(100), "assistant")];
    const underResult = capChatGptHistoryMessages(underLimit, CHATGPT_HISTORY_LIMIT_TOKENS);
    expect(underResult.droppedCount).toBe(0);
    expect(underResult.messages.map((message) => message.content)).toEqual(
      underLimit.map((message) => message.content),
    );
    expect(
      underResult.messages.some((message) => message.content.startsWith("[older history omitted:")),
    ).toBe(false);

    // 上限ちょうどはそのまま通す（マーカーを付けない）。
    const exactLimit = [
      entry("a".repeat(1_000)),
      entry("b".repeat(CHATGPT_HISTORY_LIMIT_TOKENS - 1_000)),
    ];
    const exactResult = capChatGptHistoryMessages(exactLimit, CHATGPT_HISTORY_LIMIT_TOKENS);
    expect(exactResult.droppedCount).toBe(0);
    expect(exactResult.messages.map((message) => message.content)).toEqual(
      exactLimit.map((message) => message.content),
    );
  });

  it("never drops or cuts a single message that alone exceeds the limit", () => {
    const single = [entry("a".repeat(CHATGPT_HISTORY_LIMIT_TOKENS + 1))];
    const result = capChatGptHistoryMessages(single, CHATGPT_HISTORY_LIMIT_TOKENS);
    expect(result.droppedCount).toBe(0);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.content).toBe("a".repeat(CHATGPT_HISTORY_LIMIT_TOKENS + 1));
  });

  it("drops only the oldest entry when the newest message alone still exceeds the limit", () => {
    const messages = [entry("a".repeat(100)), entry("b".repeat(20_000), "assistant")];
    const result = capChatGptHistoryMessages(messages, CHATGPT_HISTORY_LIMIT_TOKENS);
    expect(result.droppedCount).toBe(1);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toEqual({
      role: "system",
      content: "[older history omitted: 1 entries]",
    });
    expect(result.messages[1]?.content).toBe("b".repeat(20_000));
    // 入力配列は変更しない。
    expect(messages.map((message) => message.content)).toEqual([
      "a".repeat(100),
      "b".repeat(20_000),
    ]);
  });

  it("accounts for the marker's own length when the dropped count crosses a digit boundary", () => {
    const messages = Array.from({ length: 20 }, () => entry("a".repeat(1_700)));
    const result = capChatGptHistoryMessages(messages, CHATGPT_HISTORY_LIMIT_TOKENS);
    expect(result.droppedCount).toBe(11);
    expect(result.messages).toHaveLength(10);
    expect(result.messages[0]).toEqual({
      role: "system",
      content: "[older history omitted: 11 entries]",
    });
    expect(result.messages.slice(1).map((message) => message.content)).toEqual(
      messages.slice(11).map((message) => message.content),
    );
    const total = result.messages.reduce(
      (sum, message) => sum + estimateChatGptTokens(message.content),
      0,
    );
    expect(total).toBeLessThanOrEqual(CHATGPT_HISTORY_LIMIT_TOKENS);
  });

  // 同じ入力（1,700 バイト × 20 件）で桁上がりの境界を両側から固定する。
  // 10 件落としは 17,000 + マーカー 35 バイト = 17,035、11 件落としは 15,300 + 35 = 15,335。
  // マーカーのコストを無視する実装や常に 34 バイトと見積る実装は 17,034 のケースで
  // 10 件落としと誤判定するため、この 2 ケースが判別力を持つ。
  it("pins the digit-boundary marker cost from both sides at 17,034 and 17,035 tokens", () => {
    const messages = Array.from({ length: 20 }, () => entry("a".repeat(1_700)));
    const totalOf = (capped: readonly ChatGptMessage[]): number =>
      capped.reduce((sum, message) => sum + estimateChatGptTokens(message.content), 0);

    // 10 件落としは 17,035 で上限 17,034 を 1 バイト超えるため、11 件落とす。
    const justOver = capChatGptHistoryMessages(messages, 17_034);
    expect(justOver.droppedCount).toBe(11);
    expect(justOver.messages[0]).toEqual({
      role: "system",
      content: "[older history omitted: 11 entries]",
    });
    expect(justOver.messages.slice(1).map((message) => message.content)).toEqual(
      messages.slice(11).map((message) => message.content),
    );
    expect(justOver.messages).toHaveLength(10);
    expect(totalOf(justOver.messages)).toBeLessThanOrEqual(17_034);

    // 10 件落としは 17,035 ちょうどで収まるため、10 件で止める。
    const exact = capChatGptHistoryMessages(messages, 17_035);
    expect(exact.droppedCount).toBe(10);
    expect(exact.messages[0]).toEqual({
      role: "system",
      content: "[older history omitted: 10 entries]",
    });
    expect(exact.messages.slice(1).map((message) => message.content)).toEqual(
      messages.slice(10).map((message) => message.content),
    );
    expect(exact.messages).toHaveLength(11);
    expect(totalOf(exact.messages)).toBe(17_035);
    expect(totalOf(exact.messages)).toBeLessThanOrEqual(17_035);
  });
});
