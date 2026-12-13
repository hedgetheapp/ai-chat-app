import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GeminiAgyAdapter } from "./adapter-gemini";
import { serializeStructuredHistory, utf8ByteLength } from "./adapter-runtime";
import { loadConfig, PROXY_ENV_KEYS } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse } from "./worker-api";

type CapturedInvocation = {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  filesInCwd: string[];
  geminiMd: string | null;
  settingsJson: unknown;
  historyFileExists: boolean;
};

async function createStubAgy(
  dir: string,
  capturePath: string,
  scriptBody: string,
): Promise<string> {
  const binPath = join(dir, "stub-agy");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const cwd = process.cwd();
const filesInCwd = fs.readdirSync(cwd).sort();
const geminiMdPath = path.join(cwd, "GEMINI.md");
const settingsPath = path.join(cwd, ".agy-settings.json");
const historyPath = path.join(cwd, "context", "history.md");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd,
  env: process.env,
  filesInCwd,
  geminiMd: fs.existsSync(geminiMdPath) ? fs.readFileSync(geminiMdPath, "utf8") : null,
  settingsJson: fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : null,
  historyFileExists: fs.existsSync(historyPath),
}));
${scriptBody}
`;
  await writeFile(binPath, script, { mode: 0o700 });
  await chmod(binPath, 0o700);
  return binPath;
}

function makeClaim(overrides?: {
  sessionPlan?: ClaimResponse["session_plan"];
  history?: ClaimResponse["confirmed_history"];
  customPrompt?: string | null;
}): ClaimResponse {
  return {
    job: {
      id: "job-g1",
      conversation_id: "conv-g1",
      message_id: "msg-2",
      provider_id: "gemini_agy",
      target_member_id: "member-g1",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model: "gemini-4-neon",
      effective_effort: "high",
      effective_custom_prompt:
        overrides?.customPrompt !== undefined ? overrides.customPrompt : "Member prompt for Gemini",
      effective_config_hash: "cfg-hash-1",
      turn_seq: 2,
    },
    lease_token: "lease-g1",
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
        content_md: "Prior message",
      },
      {
        id: "msg-2",
        turn_seq: 2,
        server_seq: 2,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Current question",
      },
    ],
  };
}

describe("GeminiAgyAdapter", () => {
  it("builds args, stages GEMINI.md only, isolates env, parses stream-json, and cleans trial cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-adapter-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });
    await writeFile(join(providerHome, "oauth-sentinel"), "keep-me");

    const prevToken = process.env.RUNNER_AUTH_TOKEN;
    const prevMarker = process.env.UNRELATED_RUNNER_ENV;
    process.env.RUNNER_AUTH_TOKEN = "sentinel-runner-auth";
    process.env.UNRELATED_RUNNER_ENV = "should-not-leak";

    try {
      const binPath = await createStubAgy(
        root,
        capturePath,
        `
console.log(JSON.stringify({
  event: "init",
  conversation_id: "agy-conv-123",
  init: { model: "Gemini 4 Neon (Medium)", cwd: process.cwd(), tools: [], permission_mode: "request-review" }
}));
console.log(JSON.stringify({
  event: "step_update",
  step_update: { conversation_id: "agy-conv-123", step_index: 0, state: "DONE", step_type: "user_input", text_delta: "ignored user prompt" }
}));
console.log(JSON.stringify({
  event: "step_update",
  step_update: { conversation_id: "agy-conv-123", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hello " }
}));
console.log(JSON.stringify({
  event: "step_update",
  step_update: { conversation_id: "agy-conv-123", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "from Gemini" }
}));
console.log(JSON.stringify({
  event: "step_update",
  step_update: { conversation_id: "agy-conv-123", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 35 } }
}));
console.log(JSON.stringify({ event: "unknown_future_event", payload: { ignored: true } }));
console.log(JSON.stringify({
  event: "result",
  result: {
    conversation_id: "agy-conv-123",
    status: "SUCCESS",
    response: "Hello from Gemini\\n",
    duration_seconds: 1.25,
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 35 }
  }
}));
`,
      );

      const adapter = new GeminiAgyAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 120_000,
      });

      const claim = makeClaim();
      const handle = adapter.start({ jobId: claim.job.id, providerId: "gemini_agy", claim });
      expect(handle.pid).toBeGreaterThan(0);

      const outcome = await handle.completion;
      expect(outcome).toEqual({
        kind: "completed",
        contentMd: "Hello from Gemini\n",
        partialContentMd: "Hello from Gemini\n",
        sessionOutcome: {
          mode: "fresh_with_history",
          provider_session_id: "agy-conv-123",
          actual_model: "Gemini 4 Neon (Medium)",
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            thinking_tokens: 5,
            total_tokens: 35,
          },
        },
      });

      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedInvocation;
      expect(captured.argv).toContain("--output-format");
      expect(captured.argv).toContain("stream-json");
      expect(captured.argv).toContain("--settings");
      expect(captured.argv).toContain("--print-timeout");
      expect(captured.argv).toContain("120s");
      expect(captured.argv).toContain("--model");
      expect(captured.argv).toContain("gemini-4-neon");
      expect(captured.argv).toContain("--effort");
      expect(captured.argv).toContain("high");
      expect(captured.argv).not.toContain("--conversation");
      expect(captured.argv).not.toContain("--sandbox");

      // GEMINI.md only, no AGENTS.md
      expect(captured.filesInCwd).toContain("GEMINI.md");
      expect(captured.filesInCwd).not.toContain("AGENTS.md");
      expect(captured.geminiMd).toBe("Member prompt for Gemini");
      expect(captured.settingsJson).toEqual({ permissions: { allow: [] } });
      expect(captured.historyFileExists).toBe(true);

      // Environment isolation
      expect(captured.env.HOME).toBe(providerHome);
      expect(captured.env.RUNNER_AUTH_TOKEN).toBeUndefined();
      expect(captured.env.UNRELATED_RUNNER_ENV).toBeUndefined();
      expect(captured.env.TMPDIR).toBeTruthy();

      // Trial cwd cleaned up; provider home preserved
      expect(existsSync(captured.cwd)).toBe(false);
      expect(existsSync(join(providerHome, "oauth-sentinel"))).toBe(true);
    } finally {
      if (prevToken === undefined) delete process.env.RUNNER_AUTH_TOKEN;
      else process.env.RUNNER_AUTH_TOKEN = prevToken;
      if (prevMarker === undefined) delete process.env.UNRELATED_RUNNER_ENV;
      else process.env.UNRELATED_RUNNER_ENV = prevMarker;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses --conversation when session .db exists, and falls back to fresh_with_history when missing or symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-reuse-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    const convDir = join(providerHome, ".gemini", "antigravity-cli", "conversations");
    await mkdir(convDir, { recursive: true });
    await writeFile(join(convDir, "conv-existing.db"), "sqlite-bytes");
    await writeFile(join(root, "outside.db"), "outside");
    await symlink(join(root, "outside.db"), join(convDir, "conv-symlink.db"));

    try {
      const binPath = await createStubAgy(
        root,
        capturePath,
        `
console.log(JSON.stringify({ event: "init", init: { model: "Gemini 4 Neon (Medium)" } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Resumed ok" } }));
`,
      );
      const adapter = new GeminiAgyAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });

      // Hit: regular .db exists
      const hitClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "conv-existing",
          execution_session_id: "exec-1",
        },
      });
      const hitOutcome = await adapter.start({
        jobId: hitClaim.job.id,
        providerId: "gemini_agy",
        claim: hitClaim,
      }).completion;
      expect(hitOutcome.kind).toBe("completed");
      if (hitOutcome.kind === "completed") {
        expect(hitOutcome.sessionOutcome.mode).toBe("reuse_provider_session");
        expect(hitOutcome.sessionOutcome.provider_session_id).toBe("conv-existing");
      }
      const hitCapture = JSON.parse(await readFile(capturePath, "utf8")) as CapturedInvocation;
      const convIdx = hitCapture.argv.indexOf("--conversation");
      expect(convIdx).toBeGreaterThan(-1);
      expect(hitCapture.argv[convIdx + 1]).toBe("conv-existing");
      expect(hitCapture.historyFileExists).toBe(false);

      // Miss: .db missing -> fallback to fresh_with_history
      const missClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "conv-missing",
          execution_session_id: "exec-2",
        },
      });
      const missOutcome = await adapter.start({
        jobId: missClaim.job.id,
        providerId: "gemini_agy",
        claim: missClaim,
      }).completion;
      expect(missOutcome.kind).toBe("completed");
      if (missOutcome.kind === "completed") {
        expect(missOutcome.sessionOutcome.mode).toBe("fresh_with_history");
      }
      const missCapture = JSON.parse(await readFile(capturePath, "utf8")) as CapturedInvocation;
      expect(missCapture.argv).not.toContain("--conversation");
      expect(missCapture.historyFileExists).toBe(true);

      // Symlink .db must be rejected as non-regular file -> fallback
      const symlinkClaim = makeClaim({
        sessionPlan: {
          mode: "reuse_provider_session",
          provider_session_id: "conv-symlink",
          execution_session_id: "exec-3",
        },
      });
      const symlinkOutcome = await adapter.start({
        jobId: symlinkClaim.job.id,
        providerId: "gemini_agy",
        claim: symlinkClaim,
      }).completion;
      expect(symlinkOutcome.kind).toBe("completed");
      if (symlinkOutcome.kind === "completed") {
        expect(symlinkOutcome.sessionOutcome.mode).toBe("fresh_with_history");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails on status != SUCCESS or empty response and still cleans trial cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-fail-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binBadStatus = await createStubAgy(
        root,
        capturePath,
        `
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "user_input", text_delta: "not-response" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "partial " } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "delta" } }));
console.log(JSON.stringify({ event: "result", result: { status: "ERROR" } }));
`,
      );
      const adapterBadStatus = new GeminiAgyAdapter({
        binaryPath: binBadStatus,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });
      const claim = makeClaim();
      const badOutcome = await adapterBadStatus.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      }).completion;
      expect(badOutcome.kind).toBe("failed");
      if (badOutcome.kind === "failed") {
        expect(badOutcome.errorCode).toBe("CLI_RESPONSE_INVALID");
        expect(badOutcome.partialContentMd).toBe("partial delta");
        const diag = JSON.parse(badOutcome.errorMessage ?? "{}");
        expect(diag).toMatchObject({
          stage: "collect",
          reason: "status_not_success",
          exit_code: 0,
          provider_status: "ERROR",
        });
      }
      const captured = JSON.parse(await readFile(capturePath, "utf8")) as CapturedInvocation;
      expect(existsSync(captured.cwd)).toBe(false);

      // Empty response even with status == SUCCESS
      const binEmpty = await createStubAgy(
        root,
        capturePath,
        `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "   " } }));`,
      );
      const adapterEmpty = new GeminiAgyAdapter({
        binaryPath: binEmpty,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      });
      const emptyOutcome = await adapterEmpty.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      }).completion;
      expect(emptyOutcome.kind).toBe("failed");
      if (emptyOutcome.kind === "failed") {
        expect(JSON.parse(emptyOutcome.errorMessage ?? "{}").reason).toBe("empty_response");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops before launch when history or current turn exceeds limits, and passes at exact boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-limit-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubAgy(
        root,
        capturePath,
        `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));`,
      );
      const claim = makeClaim();
      const exactHistoryBytes = utf8ByteLength(
        serializeStructuredHistory(claim.confirmed_history.slice(0, 1)),
      );

      // Exact limit passes
      const adapterExact = new GeminiAgyAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        limits: { historyBytes: exactHistoryBytes },
      });
      const exactOutcome = await adapterExact.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      }).completion;
      expect(exactOutcome.kind).toBe("completed");

      // Over limit by 1 byte -> SESSION_UNRESUMABLE before launch
      await rm(capturePath, { force: true });
      const adapterOver = new GeminiAgyAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        limits: { historyBytes: exactHistoryBytes - 1 },
      });
      const overHandle = adapterOver.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      });
      expect(overHandle.pid).toBeUndefined();
      const overOutcome = await overHandle.completion;
      expect(overOutcome.kind).toBe("failed");
      if (overOutcome.kind === "failed") {
        expect(overOutcome.errorCode).toBe("SESSION_UNRESUMABLE");
      }
      expect(existsSync(capturePath)).toBe(false);
      // No leftover trial dirs
      const memberDir = join(trialRootDir, "gemini_agy", "member-g1");
      if (existsSync(memberDir)) {
        expect(readdirSync(memberDir)).toEqual([]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accumulates agent_response text_delta and step_update usage, and maps auth/timeout result statuses", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-delta-status-test-"));
    const capturePath = join(root, "capture.json");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const claim = makeClaim();

      // Accumulates agent_response text_delta and step_update.usage when result omits response/usage
      const binDeltaOnly = await createStubAgy(
        root,
        capturePath,
        `
console.log(JSON.stringify({ event: "init", conversation_id: "agy-conv-delta", init: { model: "Gemini 4 Neon" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "user_input", text_delta: "should-ignore" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "こんに" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "ちは" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 10, cache_read_tokens: 0, total_tokens: 120 } } }));
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));
`,
      );
      const deltaOutcome = await new GeminiAgyAdapter({
        binaryPath: binDeltaOnly,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      }).start({ jobId: claim.job.id, providerId: "gemini_agy", claim }).completion;
      expect(deltaOutcome).toEqual({
        kind: "completed",
        contentMd: "こんにちは",
        partialContentMd: "こんにちは",
        sessionOutcome: {
          mode: "fresh_with_history",
          provider_session_id: "agy-conv-delta",
          actual_model: "Gemini 4 Neon",
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 10,
            total_tokens: 120,
          },
        },
      });

      // result.status === "AUTH_REQUIRED" -> PROVIDER_AUTH_REQUIRED
      const binAuth = await createStubAgy(
        root,
        capturePath,
        `console.log(JSON.stringify({ event: "result", result: { status: "AUTH_REQUIRED" } }));`,
      );
      const authOutcome = await new GeminiAgyAdapter({
        binaryPath: binAuth,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      }).start({ jobId: claim.job.id, providerId: "gemini_agy", claim }).completion;
      expect(authOutcome.kind).toBe("failed");
      if (authOutcome.kind === "failed") {
        expect(authOutcome.errorCode).toBe("PROVIDER_AUTH_REQUIRED");
      }

      // result.status === "TIMEOUT" -> CLI_TIMEOUT
      const binTimeout = await createStubAgy(
        root,
        capturePath,
        `console.log(JSON.stringify({ event: "result", result: { status: "TIMEOUT" } }));`,
      );
      const timeoutOutcome = await new GeminiAgyAdapter({
        binaryPath: binTimeout,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
      }).start({ jobId: claim.job.id, providerId: "gemini_agy", claim }).completion;
      expect(timeoutOutcome.kind).toBe("failed");
      if (timeoutOutcome.kind === "failed") {
        expect(timeoutOutcome.errorCode).toBe("CLI_TIMEOUT");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes configured proxy env vars via Runner config and omits them when unset", async () => {
    const root = await mkdtemp(join(tmpdir(), "gemini-proxy-test-"));
    const capturePath = join(root, "capture.json");
    const stateDir = join(root, "state");
    const tmpDir = join(root, "tmp");

    try {
      const binPath = await createStubAgy(
        root,
        capturePath,
        `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));`,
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
        AGY_BIN: binPath,
        HTTP_PROXY: "http://proxy-user:proxy-pass@proxy.internal:8080",
        HTTPS_PROXY: "http://proxy-user:proxy-pass@proxy.internal:8443",
        http_proxy: "http://proxy.internal:8080",
        https_proxy: "http://proxy.internal:8443",
        NO_PROXY: "localhost,127.0.0.1",
        no_proxy: "localhost,127.0.0.1",
        UNRELATED_ENV: "must-not-pass",
      });
      const geminiWithProxy = createDefaultAdapters(configWithProxy).get("gemini_agy");
      expect(geminiWithProxy).toBeDefined();
      if (!geminiWithProxy) throw new Error("gemini_agy adapter missing");
      const outcomeWithProxy = await geminiWithProxy.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      }).completion;
      expect(outcomeWithProxy.kind).toBe("completed");

      const capturedWithProxy = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedInvocation;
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
        AGY_BIN: binPath,
        HTTP_PROXY: "   ",
      });
      const geminiWithoutProxy = createDefaultAdapters(configWithoutProxy).get("gemini_agy");
      expect(geminiWithoutProxy).toBeDefined();
      if (!geminiWithoutProxy) throw new Error("gemini_agy adapter missing");
      const outcomeWithoutProxy = await geminiWithoutProxy.start({
        jobId: claim.job.id,
        providerId: "gemini_agy",
        claim,
      }).completion;
      expect(outcomeWithoutProxy.kind).toBe("completed");

      const capturedWithoutProxy = JSON.parse(
        await readFile(capturePath, "utf8"),
      ) as CapturedInvocation;
      for (const key of PROXY_ENV_KEYS) {
        expect(capturedWithoutProxy.env[key]).toBeUndefined();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
