import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CODEX_SANDBOX_MODE, CodexExecAdapter } from "./adapter-codex";
import { serializeStructuredHistory, utf8ByteLength } from "./adapter-runtime";
import { loadConfig, PROXY_ENV_KEYS } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse, FullHistoryResult } from "./worker-api";

type CapturedCodexInvocation = {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  filesInCwd: string[];
  agentsMd: string | null;
};

async function createStubCodex(
  dir: string,
  capturePath: string,
  scriptBody: string,
): Promise<string> {
  const binPath = join(dir, "stub-codex");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdinData += chunk; });
process.stdin.on("end", () => {
  const cwd = process.cwd();
  const filesInCwd = fs.readdirSync(cwd).sort();
  const agentsPath = path.join(cwd, "AGENTS.md");
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    argv: process.argv.slice(2),
    cwd,
    env: process.env,
    stdin: stdinData,
    filesInCwd,
    agentsMd: fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, "utf8") : null,
  }));
  ${scriptBody}
});
`;
  await writeFile(binPath, script, { mode: 0o700 });
  await chmod(binPath, 0o700);
  return binPath;
}

function makeClaim(overrides?: {
  sessionPlan?: ClaimResponse["session_plan"];
  history?: ClaimResponse["confirmed_history"];
  customPrompt?: string | null;
  effectiveModel?: string | null;
  effectiveEffort?: string | null;
}): ClaimResponse {
  return {
    job: {
      id: "job-c1",
      conversation_id: "conv-c1",
      message_id: "msg-2",
      provider_id: "codex_exec",
      provider_key: "codex_exec",
      target_member_id: "member-c1",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model:
        overrides?.effectiveModel !== undefined ? overrides.effectiveModel : "gpt-6.1-terra",
      effective_effort:
        overrides?.effectiveEffort !== undefined ? overrides.effectiveEffort : "high",
      effective_custom_prompt:
        overrides?.customPrompt !== undefined ? overrides.customPrompt : "Member prompt for Codex",
      effective_config_hash: "cfg-hash-c1",
      turn_seq: 2,
    },
    lease_token: "lease-c1",
    attempt_generation: 1,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    session_plan: overrides?.sessionPlan ?? {
      mode: "fresh_with_history",
      provider_session_id: null,
      execution_session_id: null,
    },
    confirmed_history: overrides?.history ?? [
      {
        id: "msg-1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Prior codex message",
      },
      {
        id: "msg-2",
        turn_seq: 2,
        server_seq: 2,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Current codex prompt",
      },
    ],
  };
}

describe("CodexExecAdapter", () => {
  it("runs fresh exec with stdin prompt, AGENTS.md only, isolated env, ignores stderr warnings, and cleans trial cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-adapter-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });
    await writeFile(join(providerHome, "auth-sentinel"), "keep-me");

    const prevToken = process.env.RUNNER_AUTH_TOKEN;
    const prevCfId = process.env.CF_ACCESS_CLIENT_ID;
    const prevCfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    const prevMarker = process.env.UNRELATED_CODEX_TEST_ENV;
    process.env.RUNNER_AUTH_TOKEN = "sentinel-runner-auth";
    process.env.CF_ACCESS_CLIENT_ID = "sentinel-cf-id";
    process.env.CF_ACCESS_CLIENT_SECRET = "sentinel-cf-secret";
    process.env.UNRELATED_CODEX_TEST_ENV = "should-not-leak";

    try {
      const binPath = await createStubCodex(
        root,
        capturePath,
        `
process.stderr.write("WARN: model list refresh timed out\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-new-001" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "item-1", type: "agent_message", text: "Hello from Codex" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 34, reasoning_tokens: 6, total_tokens: 52 } }));
`,
      );

      const adapter = new CodexExecAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });

      const claim = makeClaim();
      const handle = adapter.start({ jobId: claim.job.id, providerId: "codex_exec", claim });
      expect(handle.pid).toBeGreaterThan(0);

      const outcome = await handle.completion;
      expect(outcome).toEqual({
        kind: "completed",
        contentMd: "Hello from Codex",
        partialContentMd: "Hello from Codex",
        sessionOutcome: {
          mode: "fresh_with_history",
          provider_session_id: "thread-new-001",
          actual_model: null,
          usage: {
            input_tokens: 12,
            output_tokens: 34,
            thinking_tokens: 6,
            total_tokens: 52,
          },
        },
      });

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedCodexInvocation;
      expect(captured.argv).toEqual([
        "exec",
        "--sandbox",
        CODEX_SANDBOX_MODE,
        "--skip-git-repo-check",
        "--json",
        "-m",
        "gpt-6.1-terra",
        "-c",
        'model_reasoning_effort="high"',
        "-",
      ]);

      // Stdin includes both prior history and current turn
      expect(captured.stdin).toContain("Prior codex message");
      expect(captured.stdin).toContain("Current codex prompt");

      // AGENTS.md only, no GEMINI.md
      expect(captured.filesInCwd).toContain("AGENTS.md");
      expect(captured.filesInCwd).not.toContain("GEMINI.md");
      expect(captured.agentsMd).toBe("Member prompt for Codex");

      // Env isolation
      expect(captured.env.HOME).toBe(providerHome);
      expect(captured.env.RUNNER_AUTH_TOKEN).toBeUndefined();
      expect(captured.env.CF_ACCESS_CLIENT_ID).toBeUndefined();
      expect(captured.env.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
      expect(captured.env.UNRELATED_CODEX_TEST_ENV).toBeUndefined();
      expect(captured.env.CODEX_BIN).toBeUndefined();

      // Cleanup verified
      expect(existsSync(captured.cwd)).toBe(false);
      expect(existsSync(join(providerHome, "auth-sentinel"))).toBe(true);
    } finally {
      if (prevToken === undefined) delete process.env.RUNNER_AUTH_TOKEN;
      else process.env.RUNNER_AUTH_TOKEN = prevToken;
      if (prevCfId === undefined) delete process.env.CF_ACCESS_CLIENT_ID;
      else process.env.CF_ACCESS_CLIENT_ID = prevCfId;
      if (prevCfSecret === undefined) delete process.env.CF_ACCESS_CLIENT_SECRET;
      else process.env.CF_ACCESS_CLIENT_SECRET = prevCfSecret;
      if (prevMarker === undefined) delete process.env.UNRELATED_CODEX_TEST_ENV;
      else process.env.UNRELATED_CODEX_TEST_ENV = prevMarker;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("places --sandbox before resume on exact rollout thread_id match, and falls back to fresh on mismatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-resume-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    const dateDir = join(providerHome, ".codex", "sessions", "2026", "12", "12");
    await mkdir(dateDir, { recursive: true });
    await writeFile(
      join(dateDir, "rollout-2026-12-12T10-00-00-thread-exact-999.jsonl"),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: "thread-exact-999", cwd: "/tmp/old" },
      })}\n`,
    );

    try {
      const binPath = await createStubCodex(
        root,
        capturePath,
        `
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-exact-999" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Resumed codex" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 7 } }));
`,
      );
      const adapter = new CodexExecAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });

      // Hit: exact thread_id in rollout JSONL
      const hitClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "thread-exact-999",
          execution_session_id: "exec-c1",
        },
      });
      const hitOutcome = await adapter.start({
        jobId: hitClaim.job.id,
        providerId: "codex_exec",
        claim: hitClaim,
      }).completion;
      expect(hitOutcome.kind).toBe("completed");
      if (hitOutcome.kind === "completed") {
        expect(hitOutcome.sessionOutcome.mode).toBe("reuse_provider_session");
        expect(hitOutcome.sessionOutcome.provider_session_id).toBe("thread-exact-999");
      }

      const hitCapture = JSON.parse(await readFile(capturePath, "utf8")) as CapturedCodexInvocation;
      const sandboxIdx = hitCapture.argv.indexOf("--sandbox");
      const resumeIdx = hitCapture.argv.indexOf("resume");
      expect(sandboxIdx).toBeGreaterThan(-1);
      expect(resumeIdx).toBeGreaterThan(sandboxIdx);
      expect(hitCapture.argv).toContain("thread-exact-999");
      expect(hitCapture.argv[hitCapture.argv.length - 1]).toBe("-");
      // Resume mode does not re-inject prior history
      expect(hitCapture.stdin).not.toContain("Prior codex message");
      expect(hitCapture.stdin).toContain("Current codex prompt");

      // Miss: partial/non-matching thread_id -> fallback to fresh_with_history
      const missClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "thread-exact-99",
          execution_session_id: "exec-c2",
        },
      });
      const missOutcome = await adapter.start({
        jobId: missClaim.job.id,
        providerId: "codex_exec",
        claim: missClaim,
      }).completion;
      expect(missOutcome.kind).toBe("completed");
      if (missOutcome.kind === "completed") {
        expect(missOutcome.sessionOutcome.mode).toBe("fresh_with_history");
      }
      const missCapture = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedCodexInvocation;
      expect(missCapture.argv).not.toContain("resume");
      expect(missCapture.stdin).toContain("Prior codex message");

      // Negative test (I-02): another session's session_meta + matching thread_id in unrelated record must NOT resume
      await writeFile(
        join(dateDir, "rollout-2026-12-12T10-05-00-thread-other.jsonl"),
        `${JSON.stringify({
          type: "session_meta",
          payload: { id: "thread-other", session_id: "thread-spoofed-123" },
        })}\n${JSON.stringify({
          type: "event_msg",
          thread_id: "thread-spoofed-123",
          payload: { text: "unrelated record referencing another thread" },
        })}\n`,
      );
      const spoofedClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "thread-spoofed-123",
          execution_session_id: "exec-c3",
        },
      });
      const spoofedOutcome = await adapter.start({
        jobId: spoofedClaim.job.id,
        providerId: "codex_exec",
        claim: spoofedClaim,
      }).completion;
      expect(spoofedOutcome.kind).toBe("completed");
      if (spoofedOutcome.kind === "completed") {
        expect(spoofedOutcome.sessionOutcome.mode).toBe("fresh_with_history");
      }
      const spoofedCapture = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedCodexInvocation;
      expect(spoofedCapture.argv).not.toContain("resume");
      expect(spoofedCapture.stdin).toContain("Prior codex message");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails on exit 0 with item.type=error or empty response, and returns prepare failure when binary is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-fail-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      // Missing binary -> preparation failure before launch
      const adapterMissing = new CodexExecAdapter({
        binaryPath: join(root, "nonexistent-codex"),
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });
      const claim = makeClaim();
      const missingHandle = adapterMissing.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      });
      expect(missingHandle.pid).toBeUndefined();
      const missingOutcome = await missingHandle.completion;
      expect(missingOutcome.kind).toBe("failed");
      if (missingOutcome.kind === "failed") {
        expect(missingOutcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
        expect(JSON.parse(missingOutcome.errorMessage ?? "{}")).toMatchObject({
          stage: "prepare",
          reason: "binary_not_found",
          side_effect: "confirmed_not_started",
          child: "not_started",
        });
      }

      // Exit 0 + item.type="error" -> failed
      const binItemError = await createStubCodex(
        root,
        capturePath,
        `
console.log(JSON.stringify({ type: "item.completed", item: { type: "error", message: "sandbox denied" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ignored text" } }));
`,
      );
      const adapterItemError = new CodexExecAdapter({
        binaryPath: binItemError,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });
      const errorOutcome = await adapterItemError.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;
      expect(errorOutcome.kind).toBe("failed");
      if (errorOutcome.kind === "failed") {
        expect(errorOutcome.errorCode).toBe("CLI_RESPONSE_INVALID");
        const diag = JSON.parse(errorOutcome.errorMessage ?? "{}");
        expect(diag).toMatchObject({
          stage: "collect",
          reason: "jsonl_error_item",
          exit_code: 0,
          provider_status: "item_error",
        });
        // Never leak raw error message body into diagnostic
        expect(errorOutcome.errorMessage).not.toContain("sandbox denied");
      }
      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedCodexInvocation;
      expect(existsSync(captured.cwd)).toBe(false);

      // Exit 0 + empty response alone (no error event) -> failed with empty_response (M-05)
      const binEmptyResponse = await createStubCodex(
        root,
        capturePath,
        `
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-empty-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "   " } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 0 } }));
`,
      );
      const adapterEmptyResponse = new CodexExecAdapter({
        binaryPath: binEmptyResponse,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });
      const emptyOutcome = await adapterEmptyResponse.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;
      expect(emptyOutcome.kind).toBe("failed");
      if (emptyOutcome.kind === "failed") {
        expect(emptyOutcome.errorCode).toBe("CLI_RESPONSE_INVALID");
        expect(JSON.parse(emptyOutcome.errorMessage ?? "{}")).toMatchObject({
          stage: "collect",
          reason: "empty_response",
          exit_code: 0,
        });
      }

      // Measurement limit: current turn exceeded -> INPUT_LIMIT_EXCEEDED
      const exactHistoryBytes = utf8ByteLength(
        serializeStructuredHistory(claim.confirmed_history.slice(0, 1)),
      );
      const adapterTurnLimit = new CodexExecAdapter({
        binaryPath: binItemError,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        limits: { historyBytes: exactHistoryBytes, currentTurnBytes: 5 },
      });
      const turnLimitOutcome = await adapterTurnLimit.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;
      expect(turnLimitOutcome.kind).toBe("failed");
      if (turnLimitOutcome.kind === "failed") {
        expect(turnLimitOutcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
        expect(JSON.parse(turnLimitOutcome.errorMessage ?? "{}").measurement.category).toBe(
          "current_turn",
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes configured proxy env vars via Runner config and omits them when unset", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-proxy-test-"));
    const capturePath = join(root, "capture.json");
    const stateDir = join(root, "state");
    const tmpDir = join(root, "tmp");

    try {
      const binPath = await createStubCodex(
        root,
        capturePath,
        `
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-proxy-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
`,
      );
      const claim = makeClaim();

      // Configured proxy env vars are forwarded via loadConfig -> createDefaultAdapters
      const configWithProxy = loadConfig({
        WORKER_URL: "http://127.0.0.1:8787",
        RUNNER_AUTH_TOKEN: "secret-runner-token",
        RUNNER_ID: "runner-proxy-1",
        RUNTIME_ENV_ID: "env-1",
        RUNNER_STATE_DIR: stateDir,
        RUNNER_TMP_DIR: tmpDir,
        CODEX_BIN: binPath,
        HTTP_PROXY: "http://proxy-user:proxy-pass@proxy.internal:8080",
        HTTPS_PROXY: "http://proxy-user:proxy-pass@proxy.internal:8443",
        http_proxy: "http://proxy.internal:8080",
        https_proxy: "http://proxy.internal:8443",
        NO_PROXY: "localhost,127.0.0.1",
        no_proxy: "localhost,127.0.0.1",
        UNRELATED_ENV: "must-not-pass",
      });
      const codexWithProxy = createDefaultAdapters(configWithProxy).get("codex_exec");
      expect(codexWithProxy).toBeDefined();
      if (!codexWithProxy) throw new Error("codex_exec adapter missing");
      const outcomeWithProxy = await codexWithProxy.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;
      expect(outcomeWithProxy.kind).toBe("completed");

      const capturedWithProxy = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedCodexInvocation;
      expect(capturedWithProxy.env.HTTP_PROXY).toBe(
        "http://proxy-user:proxy-pass@proxy.internal:8080",
      );
      expect(capturedWithProxy.env.HTTPS_PROXY).toBe(
        "http://proxy-user:proxy-pass@proxy.internal:8443",
      );
      expect(capturedWithProxy.env.http_proxy).toBe("http://proxy.internal:8080");
      expect(capturedWithProxy.env.https_proxy).toBe("http://proxy.internal:8443");
      expect(capturedWithProxy.env.NO_PROXY).toBe("localhost,127.0.0.1");
      expect(capturedWithProxy.env.no_proxy).toBe("localhost,127.0.0.1");
      expect(capturedWithProxy.env.RUNNER_AUTH_TOKEN).toBeUndefined();
      expect(capturedWithProxy.env.UNRELATED_ENV).toBeUndefined();

      // Unset proxy env vars are not present in child env
      const configWithoutProxy = loadConfig({
        WORKER_URL: "http://127.0.0.1:8787",
        RUNNER_AUTH_TOKEN: "secret-runner-token",
        RUNNER_ID: "runner-proxy-2",
        RUNTIME_ENV_ID: "env-1",
        RUNNER_STATE_DIR: stateDir,
        RUNNER_TMP_DIR: tmpDir,
        CODEX_BIN: binPath,
        HTTPS_PROXY: "",
      });
      const codexWithoutProxy = createDefaultAdapters(configWithoutProxy).get("codex_exec");
      expect(codexWithoutProxy).toBeDefined();
      if (!codexWithoutProxy) throw new Error("codex_exec adapter missing");
      const outcomeWithoutProxy = await codexWithoutProxy.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;
      expect(outcomeWithoutProxy.kind).toBe("completed");

      const capturedWithoutProxy = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedCodexInvocation;
      for (const key of PROXY_ENV_KEYS) {
        expect(capturedWithoutProxy.env[key]).toBeUndefined();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails before launch with PROVIDER_CONFIG_INVALID when effective_model is null or blank (Q-01)", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-model-missing-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubCodex(
        root,
        capturePath,
        `console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));`,
      );
      const adapter = new CodexExecAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });

      for (const effectiveModel of [null, "   "]) {
        const claim = makeClaim({ effectiveModel });
        const handle = adapter.start({
          jobId: claim.job.id,
          providerId: "codex_exec",
          claim,
        });
        expect(handle.pid).toBeUndefined();
        const outcome = await handle.completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.outcomeUnknown).toBe(false);
          expect(outcome.sessionDirty).toBe(false);
          expect(JSON.parse(outcome.errorMessage ?? "{}")).toMatchObject({
            stage: "prepare",
            reason: "effective_model_missing",
            side_effect: "confirmed_not_started",
            child: "not_started",
          });
        }
        expect(existsSync(capturePath)).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails with send/stdin_write_failed and outcomeUnknown=true when stdin write fails even if child exits 0 with output (Q-05)", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-stdin-fail-"));
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      // Child closes stdin immediately without reading, emits valid response, and exits 0.
      const binPath = join(root, "stub-codex-epipe");
      const script = `#!${process.execPath}
process.stdin.destroy();
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-epipe-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Response despite EPIPE" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
process.exit(0);
`;
      await writeFile(binPath, script, { mode: 0o700 });
      await chmod(binPath, 0o700);

      // Large payload (> pipe buffer) ensures parent stdin.end() observes EPIPE.
      const largeContent = "x".repeat(256 * 1024);
      const claim = makeClaim({
        history: [
          {
            id: "msg-2",
            turn_seq: 1,
            server_seq: 1,
            sender_type: "user",
            sender_member_id: null,
            content_md: largeContent,
          },
        ],
      });

      const adapter = new CodexExecAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        limits: {
          currentTurnBytes: 512 * 1024,
          totalBudgetBytes: 512 * 1024,
          transportBytes: 512 * 1024,
        },
      });

      const outcome = await adapter.start({
        jobId: claim.job.id,
        providerId: "codex_exec",
        claim,
      }).completion;

      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.outcomeUnknown).toBe(true);
        expect(outcome.sessionDirty).toBe(true);
        expect(JSON.parse(outcome.errorMessage ?? "{}")).toMatchObject({
          stage: "send",
          reason: "stdin_write_failed",
          side_effect: "unknown",
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CodexExecAdapter: verified history transfer", () => {
  const cases = [
    "empty reuse",
    "empty miss",
    "nonempty reuse forbidden",
    "only current",
    "too_large",
    "failed",
    "rejected",
    "wrong ID",
    "duplicate current",
    "missing capability with hit",
    "missing capability with miss",
    "stop pending",
  ] as const;
  it.each(cases)("%s", async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "codex-history-guard-"));
    const providerHome = join(root, "home");
    const capture = join(root, "invocation.json");
    try {
      if (
        scenario !== "empty miss" &&
        scenario !== "only current" &&
        scenario !== "missing capability with miss"
      ) {
        const dir = join(providerHome, ".codex", "sessions", "2026", "12", "12");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "rollout-test-saved.jsonl"),
          JSON.stringify({ type: "session_meta", payload: { id: "saved" } }) + "\n",
        );
      }
      const binaryPath = await createStubCodex(
        root,
        capture,
        'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok"}}));',
      );
      const adapter = new CodexExecAdapter({
        binaryPath,
        providerHome,
        trialRootDir: join(root, "trials"),
        timeoutMs: 60000,
      });
      const fixture = makeClaim();
      const [prior, current] = fixture.confirmed_history;
      if (!prior || !current) throw new Error("invalid fixture");
      const nonempty = ![
        "empty reuse",
        "empty miss",
        "only current",
        "missing capability with hit",
        "missing capability with miss",
      ].includes(scenario);
      const older = { ...prior, id: "m0", content_md: "older-full-only" };
      const fetchedPrior = { ...prior, content_md: "canonical-full-prior" };
      const full = scenario === "only current" ? [current] : [older, fetchedPrior, current];
      const claim = makeClaim({
        history: nonempty ? [{ ...prior, content_md: "delta-body" }, current] : [current],
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "saved",
          execution_session_id: "exec-1",
          history_transfer: {
            mode: "delta_verified",
            synced_fingerprint: "s",
            synced_through_turn_seq: 1,
            synced_through_server_seq: 1,
            base_fingerprint: "b",
            base_entry_ids: full.slice(0, -1).map((e) => e.id),
            delta_entry_count: nonempty ? 1 : 0,
            full_entry_count: full.length - 1,
          },
        },
      });
      const original = structuredClone(claim);
      let release!: (value: FullHistoryResult) => void;
      const fetchFullHistory = vi.fn(async (): Promise<FullHistoryResult> => {
        if (scenario === "too_large") return { kind: "too_large", entry: prior };
        if (scenario === "failed") return { kind: "failed", reason: "lease_lost" };
        if (scenario === "rejected") throw new Error("network");
        if (scenario === "wrong ID") return { kind: "ok", entries: [prior, older, current] };
        if (scenario === "duplicate current") return { kind: "ok", entries: [...full, current] };
        if (scenario === "stop pending")
          return new Promise((resolve) => {
            release = resolve;
          });
        return { kind: "ok", entries: full };
      });
      const handle = adapter.start({
        jobId: claim.job.id,
        providerId: adapter.providerId,
        claim,
        ...(scenario.startsWith("missing capability")
          ? {}
          : { contextFetch: { fetchFullHistory } }),
      });
      const pids: number[] = [];
      handle.onChildStarted?.((pid) => pids.push(pid));
      if (scenario === "stop pending") {
        expect(await handle.stop(0, 0)).toBe("exited");
        expect((await handle.completion).kind).toBe("failed");
        release({ kind: "ok", entries: full });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const outcome = await handle.completion;
      expect(claim).toEqual(original);
      expect(fetchFullHistory).toHaveBeenCalledTimes(
        scenario === "empty reuse" || scenario.startsWith("missing capability") ? 0 : 1,
      );
      const reused = scenario === "empty reuse";
      if (
        !reused &&
        !["empty miss", "nonempty reuse forbidden", "only current"].includes(scenario)
      ) {
        expect(outcome).toMatchObject({
          kind: "failed",
          sessionDirty: false,
          outcomeUnknown: false,
          errorMessage: expect.stringContaining("prepare"),
        });
        expect(handle.pid).toBeUndefined();
        expect(pids).toEqual([]);
        expect(existsSync(capture)).toBe(false);
        return;
      }
      expect(outcome).toMatchObject({
        kind: "completed",
        sessionOutcome: {
          mode: reused ? "reuse_provider_session" : "fresh_with_history",
          provider_session_id: reused ? "saved" : null,
        },
      });
      if (!reused) {
        expect(handle.pid).toBeGreaterThan(0);
        expect(pids).toEqual([handle.pid]);
        const late = vi.fn();
        handle.onChildStarted?.(late);
        expect(late).toHaveBeenCalledWith(handle.pid, handle.pgid);
      }
      const invocation = JSON.parse(await readFile(capture, "utf8")) as CapturedCodexInvocation;
      expect(invocation.argv.includes("resume")).toBe(reused);
      const sent = invocation.stdin;
      expect(sent).not.toContain("delta-body");
      expect(sent.split(current.content_md)).toHaveLength(2);
      for (const marker of ["older-full-only", "canonical-full-prior"]) {
        expect(sent.includes(marker)).toBe(!reused && scenario !== "only current");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
