import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeMuseTimeBudget,
  MUSE_EXECUTION_TIMEOUT_BUFFER_MS,
  MUSE_MAX_PAYLOAD_BYTES,
  MUSE_MAX_WAIT_SECONDS,
  MUSE_PRODUCTION_SOCKET_PATH,
  MUSE_PRODUCTION_STATE_DIR,
  MUSE_RESPONSE_RECOVERY_LIMIT_BYTES,
  MUSE_SOCKET_TIMEOUT_MARGIN_MS,
  MuseGadgetAdapter,
  parseMuseInfoOutput,
} from "./adapter-muse";
import { loadConfig, PROXY_ENV_KEYS, resolveAdapterConfig } from "./config";
import { createDefaultAdapters } from "./runner";
import type { ClaimResponse } from "./worker-api";

type CapturedMuseInvocation = {
  pid: number;
  subcommand: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  filesInCwd: string[];
};

async function createStubMuse(
  dir: string,
  captureLogPath: string,
  options?: {
    infoStdout?: string;
    infoExitCode?: number;
    infoScript?: string;
    sendScript?: string;
  },
): Promise<string> {
  const binPath = join(dir, "stub-musegadget");
  const infoStdout =
    options?.infoStdout ??
    [
      "version:   0.1.0",
      "node id:   dedicated-node-01",
      "BLE name:  Muse-Dedicated",
      "SDK token: 48 chars, sha256 deadbeef",
      "paired:    yes",
    ].join("\n");
  const infoExitCode = options?.infoExitCode ?? 0;
  const infoScript =
    options?.infoScript ??
    `process.stdout.write(${JSON.stringify(infoStdout)} + "\\n"); process.exit(${infoExitCode});`;
  const sendScript =
    options?.sendScript ?? `process.stdout.write("Reply from dedicated Muse\\n"); process.exit(0);`;

  const script = `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const subcommand = argv[0] || "";
const record = (stdinData) => {
  const cwd = process.cwd();
  const entry = {
    pid: process.pid,
    subcommand,
    argv,
    cwd,
    env: process.env,
    stdin: stdinData,
    filesInCwd: fs.readdirSync(cwd).sort(),
  };
  fs.appendFileSync(${JSON.stringify(captureLogPath)}, JSON.stringify(entry) + "\\n");
};

if (subcommand === "info") {
  record("");
  ${infoScript}
} else {
  let stdinData = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { stdinData += chunk; });
  process.stdin.on("end", () => {
    record(stdinData);
    ${sendScript}
  });
}
`;
  await writeFile(binPath, script, { mode: 0o700 });
  await chmod(binPath, 0o700);
  return binPath;
}

async function readCapturedLog(captureLogPath: string): Promise<CapturedMuseInvocation[]> {
  if (!existsSync(captureLogPath)) return [];
  const raw = await readFile(captureLogPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as CapturedMuseInvocation);
}

function makeClaim(overrides?: {
  history?: ClaimResponse["confirmed_history"];
  customPrompt?: string | null;
  effectiveModel?: string | null;
  sessionPlan?: ClaimResponse["session_plan"];
  messageId?: string;
}): ClaimResponse {
  return {
    job: {
      id: "job-m1",
      conversation_id: "conv-m1",
      message_id: overrides?.messageId ?? "msg-2",
      provider_id: "muse_gadget",
      provider_key: "muse_gadget",
      target_member_id: "member-m1",
      job_type: "reply",
      retry_policy: "manual_review_on_unknown",
      effective_model: overrides?.effectiveModel !== undefined ? overrides.effectiveModel : null,
      effective_effort: null,
      effective_custom_prompt:
        overrides?.customPrompt !== undefined
          ? overrides.customPrompt
          : "Respond as the dedicated Muse assistant.",
      effective_config_hash: "cfg-hash-m1",
      turn_seq: 2,
    },
    lease_token: "lease-m1",
    attempt_generation: 1,
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    session_plan: overrides?.sessionPlan ?? {
      mode: "reuse_provider_session",
      provider_session_id: "00000000-0000-4000-8000-000000000001",
      execution_session_id: null,
    },
    confirmed_history: overrides?.history ?? [
      {
        id: "msg-1",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Prior muse message",
      },
      {
        id: "msg-2",
        turn_seq: 2,
        server_seq: 2,
        sender_type: "user",
        sender_member_id: null,
        content_md: "Current muse question",
      },
    ],
  };
}

describe("MuseGadgetAdapter", () => {
  it("fails before launch when dedicated daemon config is missing or points to production paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-config-guard-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath);
      const aliasProdState = join(root, "alias-prod-state");
      const aliasProdSocket = join(root, "alias-prod-sock");
      await symlink(MUSE_PRODUCTION_STATE_DIR, aliasProdState);
      await symlink(MUSE_PRODUCTION_SOCKET_PATH, aliasProdSocket);

      const invalidConfigs = [
        { stateDir: undefined, socketPath: undefined },
        { stateDir: join(root, "dedicated-state"), socketPath: undefined },
        { stateDir: undefined, socketPath: join(root, "dedicated.sock") },
        { stateDir: MUSE_PRODUCTION_STATE_DIR, socketPath: join(root, "dedicated.sock") },
        { stateDir: `${MUSE_PRODUCTION_STATE_DIR}/`, socketPath: join(root, "dedicated.sock") },
        { stateDir: join(root, "dedicated-state"), socketPath: MUSE_PRODUCTION_SOCKET_PATH },
        { stateDir: aliasProdState, socketPath: join(root, "dedicated.sock") },
        { stateDir: join(root, "dedicated-state"), socketPath: aliasProdSocket },
      ];

      for (const cfg of invalidConfigs) {
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: cfg.stateDir,
          dedicatedSocketPath: cfg.socketPath,
          expectedNodeId: "dedicated-node-01",
        });
        const handle = adapter.start({
          jobId: "job-m-cfg",
          providerId: "muse_gadget",
          claim: makeClaim(),
        });
        const outcome = await handle.completion;
        expect(handle.pid).toBeUndefined();
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.errorMessage).toContain("dedicated_daemon_not_configured");
          expect(outcome.sessionDirty).toBe(false);
          expect(outcome.outcomeUnknown).toBe(false);
        }
      }

      // 期待 node ID 未設定は dedicated_daemon_identity_mismatch で起動前に拒否する
      for (const missingNodeId of [undefined, "", "   "]) {
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(root, "dedicated-state"),
          dedicatedSocketPath: join(root, "dedicated.sock"),
          expectedNodeId: missingNodeId,
        });
        const handle = adapter.start({
          jobId: "job-m-missing-node-id",
          providerId: "muse_gadget",
          claim: makeClaim(),
        });
        const outcome = await handle.completion;
        expect(handle.pid).toBeUndefined();
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.errorMessage).toContain("dedicated_daemon_identity_mismatch");
          expect(outcome.sessionDirty).toBe(false);
          expect(outcome.outcomeUnknown).toBe(false);
        }
      }

      expect(await readCapturedLog(captureLogPath)).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails before launch when any of the 4 canonical paths (dedicated/production state/socket) is unresolvable, and proceeds when all resolve to distinct paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-unresolvable-path-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    const dedicatedStateDir = join(root, "dedicated-state");
    const dedicatedSocketPath = join(root, "dedicated.sock");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath);
      const unresolvableTargets = [
        { name: "production-state", unresolvablePath: MUSE_PRODUCTION_STATE_DIR },
        { name: "production-socket", unresolvablePath: MUSE_PRODUCTION_SOCKET_PATH },
        { name: "dedicated-state", unresolvablePath: dedicatedStateDir },
        { name: "dedicated-socket", unresolvablePath: dedicatedSocketPath },
      ];

      for (const tc of unresolvableTargets) {
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir,
          dedicatedSocketPath,
          expectedNodeId: "dedicated-node-01",
          resolveCanonicalPath: (targetPath) =>
            targetPath === tc.unresolvablePath ? null : resolve(targetPath),
        });
        const handle = adapter.start({
          jobId: `job-m-unresolvable-${tc.name}`,
          providerId: "muse_gadget",
          claim: makeClaim(),
        });
        const outcome = await handle.completion;
        expect(handle.pid).toBeUndefined();
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.errorMessage).toContain("dedicated_daemon_not_configured");
          expect(outcome.sessionDirty).toBe(false);
          expect(outcome.outcomeUnknown).toBe(false);
        }
      }

      expect(await readCapturedLog(captureLogPath)).toHaveLength(0);

      // 全4経路が解決可能で専用経路が本番と異なる場合は後続（info → send-user-msg）へ進む
      const okAdapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        dedicatedStateDir,
        dedicatedSocketPath,
        expectedNodeId: "dedicated-node-01",
        resolveCanonicalPath: (targetPath) => resolve(targetPath),
      });
      const okOutcome = await okAdapter.start({
        jobId: "job-m-resolvable-ok",
        providerId: "muse_gadget",
        claim: makeClaim(),
      }).completion;
      expect(okOutcome.kind).toBe("completed");
      expect((await readCapturedLog(captureLogPath)).map((entry) => entry.subcommand)).toEqual([
        "info",
        "send-user-msg",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("kills musegadget info with SIGKILL on timeout when it ignores SIGTERM, returns preparation failure, and leaves no lingering child", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-info-sigkill-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath, {
        infoScript: `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
      });
      const adapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        infoTimeoutMs: 500,
        dedicatedStateDir: join(root, "state"),
        dedicatedSocketPath: join(root, "muse.sock"),
        expectedNodeId: "dedicated-node-01",
      });

      const startedAt = Date.now();
      const handle = adapter.start({
        jobId: "job-m-info-sigkill",
        providerId: "muse_gadget",
        claim: makeClaim(),
      });
      const outcome = await handle.completion;
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeGreaterThanOrEqual(400);
      expect(elapsedMs).toBeLessThan(5_000);
      expect(handle.pid).toBeUndefined();
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
        expect(outcome.errorMessage).toContain("dedicated_daemon_not_ready");
        expect(outcome.sessionDirty).toBe(false);
        expect(outcome.outcomeUnknown).toBe(false);
      }

      const log = await readCapturedLog(captureLogPath);
      expect(log.map((entry) => entry.subcommand)).toEqual(["info"]);
      const infoPid = log[0]?.pid;
      expect(typeof infoPid).toBe("number");
      if (infoPid !== undefined) {
        let alive = true;
        try {
          process.kill(infoPid, 0);
        } catch (err) {
          alive = (err as NodeJS.ErrnoException).code !== "ESRCH";
        }
        expect(alive).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("fails before send when musegadget info cannot verify paired dedicated daemon identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-info-guard-test-"));
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    expect(parseMuseInfoOutput("node id: abc (when paired)\npaired: no\n")).toBeNull();
    expect(
      parseMuseInfoOutput(
        "node id: abc\npaired: yes, with another SDK token; run `musegadget pair --force`\n",
      ),
    ).toBeNull();
    expect(parseMuseInfoOutput("node id: abc\npaired: yes\n")).toEqual({
      nodeId: "abc",
      paired: true,
    });

    const cases = [
      {
        name: "unpaired",
        infoStdout: "version: 0.1.0\nnode id: node-1 (when paired)\npaired: no",
        infoExitCode: 0,
      },
      {
        name: "wrong-sdk-token",
        infoStdout:
          "version: 0.1.0\nnode id: node-1\npaired: yes, with another SDK token; run `musegadget pair --force` to use this one",
        infoExitCode: 0,
      },
      {
        name: "info-exit-1",
        infoStdout: "",
        infoExitCode: 1,
      },
    ];

    try {
      for (const tc of cases) {
        const caseDir = join(root, tc.name);
        await mkdir(caseDir, { recursive: true });
        const captureLogPath = join(caseDir, "capture.jsonl");
        const binPath = await createStubMuse(caseDir, captureLogPath, {
          infoStdout: tc.infoStdout,
          infoExitCode: tc.infoExitCode,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(caseDir, "state"),
          dedicatedSocketPath: join(caseDir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });

        const handle = adapter.start({
          jobId: `job-m-${tc.name}`,
          providerId: "muse_gadget",
          claim: makeClaim(),
        });
        const outcome = await handle.completion;
        expect(handle.pid).toBeUndefined();
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(outcome.errorMessage).toContain("dedicated_daemon_not_ready");
        }

        const log = await readCapturedLog(captureLogPath);
        expect(log.map((entry) => entry.subcommand)).toEqual(["info"]);
      }

      // 期待 node ID が musegadget info の node id と不一致なら送信せず準備失敗、一致時のみ送信する
      {
        const caseDir = join(root, "node-id-check");
        await mkdir(caseDir, { recursive: true });
        const captureLogPath = join(caseDir, "capture.jsonl");
        const binPath = await createStubMuse(caseDir, captureLogPath);

        const mismatchAdapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(caseDir, "state"),
          dedicatedSocketPath: join(caseDir, "muse.sock"),
          expectedNodeId: "different-node-99",
        });
        const mismatchHandle = mismatchAdapter.start({
          jobId: "job-m-mismatch",
          providerId: "muse_gadget",
          claim: makeClaim(),
        });
        const mismatchOutcome = await mismatchHandle.completion;
        expect(mismatchHandle.pid).toBeUndefined();
        expect(mismatchOutcome.kind).toBe("failed");
        if (mismatchOutcome.kind === "failed") {
          expect(mismatchOutcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
          expect(mismatchOutcome.errorMessage).toContain("dedicated_daemon_identity_mismatch");
          expect(mismatchOutcome.sessionDirty).toBe(false);
          expect(mismatchOutcome.outcomeUnknown).toBe(false);
        }
        expect((await readCapturedLog(captureLogPath)).map((entry) => entry.subcommand)).toEqual([
          "info",
        ]);

        const matchAdapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(caseDir, "state"),
          dedicatedSocketPath: join(caseDir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const matchOutcome = await matchAdapter.start({
          jobId: "job-m-match",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(matchOutcome.kind).toBe("completed");
        expect((await readCapturedLog(captureLogPath)).map((entry) => entry.subcommand)).toEqual([
          "info",
          "info",
          "send-user-msg",
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("issues fresh UUID per call, passes inline prompt/history/docs via stdin without rule files, isolates env, and caps --wait at 600s", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-happy-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    const dedicatedStateDir = join(root, "dedicated-state");
    const dedicatedSocketPath = join(root, "dedicated.sock");
    await mkdir(providerHome, { recursive: true });

    const prevToken = process.env.RUNNER_AUTH_TOKEN;
    const prevCfId = process.env.CF_ACCESS_CLIENT_ID;
    const prevCfSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    process.env.RUNNER_AUTH_TOKEN = "secret-runner-token";
    process.env.CF_ACCESS_CLIENT_ID = "secret-cf-id";
    process.env.CF_ACCESS_CLIENT_SECRET = "secret-cf-secret";

    try {
      const binPath = await createStubMuse(root, captureLogPath);
      const adapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 900_000,
        dedicatedStateDir,
        dedicatedSocketPath,
        expectedNodeId: "dedicated-node-01",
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
            id: "doc-m1",
            displayName: "Notes.md",
            contentMd: "Reference note for Muse",
          },
        ],
      });

      const outcome1 = await adapter.start({
        jobId: "job-m-run1",
        providerId: "muse_gadget",
        claim: makeClaim(),
      }).completion;
      const outcome2 = await adapter.start({
        jobId: "job-m-run2",
        providerId: "muse_gadget",
        claim: makeClaim(),
      }).completion;

      expect(outcome1.kind).toBe("completed");
      expect(outcome2.kind).toBe("completed");
      if (outcome1.kind === "completed") {
        expect(outcome1.contentMd).toBe("Reply from dedicated Muse\n");
        expect(outcome1.sessionOutcome).toEqual({
          mode: "fresh_with_history",
          provider_session_id: null,
          actual_model: null,
          usage: null,
        });
      }

      const log = await readCapturedLog(captureLogPath);
      const sends = log.filter((entry) => entry.subcommand === "send-user-msg");
      expect(sends).toHaveLength(2);
      const firstSend = sends[0];
      const secondSend = sends[1];
      if (!firstSend || !secondSend) {
        throw new Error("Expected two send-user-msg invocations");
      }

      const getOpt = (argv: string[], flag: string): string | undefined => {
        const idx = argv.indexOf(flag);
        return idx !== -1 ? argv[idx + 1] : undefined;
      };
      const sessionId1 = getOpt(firstSend.argv, "--session-id");
      const sessionId2 = getOpt(secondSend.argv, "--session-id");
      expect(sessionId1).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(sessionId2).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      expect(sessionId1).not.toBe(sessionId2);
      expect(sessionId1).not.toBe("00000000-0000-4000-8000-000000000001");

      expect(getOpt(firstSend.argv, "--wait")).toBe(String(MUSE_MAX_WAIT_SECONDS));
      expect(firstSend.argv[firstSend.argv.length - 1]).toBe("-");

      expect(firstSend.filesInCwd).toEqual([]);
      expect(firstSend.stdin).toContain("Respond as the dedicated Muse assistant.");
      expect(firstSend.stdin).toContain("Prior muse message");
      expect(firstSend.stdin).toContain("Reference note for Muse");
      expect(firstSend.stdin).toContain("Current muse question");

      expect(firstSend.env.MUSEGADGET_STATE_DIR).toBe(dedicatedStateDir);
      expect(firstSend.env.MUSEGADGET_SOCKET).toBe(dedicatedSocketPath);
      expect(firstSend.env.HTTPS_PROXY).toBe("http://proxy.local:8080");
      expect(firstSend.env.RUNNER_AUTH_TOKEN).toBeUndefined();
      expect(firstSend.env.CF_ACCESS_CLIENT_ID).toBeUndefined();
      expect(firstSend.env.CF_ACCESS_CLIENT_SECRET).toBeUndefined();

      expect(existsSync(firstSend.cwd)).toBe(false);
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

  it("enforces 32,768 UTF-8 byte boundary before sending", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-limit-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath);
      const adapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        dedicatedStateDir: join(root, "state"),
        dedicatedSocketPath: join(root, "muse.sock"),
        expectedNodeId: "dedicated-node-01",
      });

      // serializeCurrentTurn wrapper overhead: "<<<AI_CHAT_CURRENT_TURN>>>\n\n<<<END_AI_CHAT_CURRENT_TURN>>>" = 58 bytes
      const wrapperOverhead = Buffer.byteLength(
        "<<<AI_CHAT_CURRENT_TURN>>>\n\n<<<END_AI_CHAT_CURRENT_TURN>>>",
        "utf8",
      );
      const exactBody = "x".repeat(MUSE_MAX_PAYLOAD_BYTES - wrapperOverhead);
      const exactOutcome = await adapter.start({
        jobId: "job-m-exact",
        providerId: "muse_gadget",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-1",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: exactBody,
            },
          ],
        }),
      }).completion;
      expect(exactOutcome.kind).toBe("completed");
      await rm(captureLogPath, { force: true });

      // 32,769 B -> 未送信の準備失敗（info すら実行されない）
      const overHandle = adapter.start({
        jobId: "job-m-over",
        providerId: "muse_gadget",
        claim: makeClaim({
          customPrompt: null,
          messageId: "msg-1",
          history: [
            {
              id: "msg-1",
              turn_seq: 1,
              server_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: `${exactBody}y`,
            },
          ],
        }),
      });
      const overOutcome = await overHandle.completion;
      expect(overHandle.pid).toBeUndefined();
      expect(await readCapturedLog(captureLogPath)).toHaveLength(0);
      expect(overOutcome.kind).toBe("failed");
      if (overOutcome.kind === "failed") {
        expect(overOutcome.errorCode).toBe("INPUT_LIMIT_EXCEEDED");
        expect(overOutcome.sessionDirty).toBe(false);
        expect(overOutcome.outcomeUnknown).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies exit 0 (>= 64 KiB vs < 64 KiB), exit 3, and exit 1 variants without leaking stderr", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-exit-classify-test-"));
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      // 1. exit 0 かつ 65,535 バイト -> completed（process.exitCode を使いフラッシュ漏れを防ぐ）
      {
        const dir = join(root, "ok-65535");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stdout.write("a".repeat(${MUSE_RESPONSE_RECOVERY_LIMIT_BYTES - 1})); process.exitCode = 0;`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-65535",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("completed");
        if (outcome.kind === "completed") {
          expect(Buffer.byteLength(outcome.contentMd, "utf8")).toBe(
            MUSE_RESPONSE_RECOVERY_LIMIT_BYTES - 1,
          );
        }
      }

      // 2. exit 0 かつ 65,536 バイトちょうど (64 KiB) -> response_recovery_incomplete (completed にしない)
      {
        const dir = join(root, "trunc-65536");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stdout.write("b".repeat(${MUSE_RESPONSE_RECOVERY_LIMIT_BYTES})); process.exitCode = 0;`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-65536",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("CLI_RESPONSE_INVALID");
          expect(outcome.errorMessage).toContain("response_recovery_incomplete");
          expect(outcome.sessionDirty).toBe(true);
          expect(outcome.outcomeUnknown).toBe(false);
          expect(outcome.partialContentMd?.length).toBe(MUSE_RESPONSE_RECOVERY_LIMIT_BYTES);
        }
      }

      // 3. exit 3 -> response_recovery_incomplete + 部分本文保持
      {
        const dir = join(root, "exit-3");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stdout.write("partial answer"); process.stderr.write("Muse was still answering: SECRET_E3\\n"); process.exit(3);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e3",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("CLI_RESPONSE_INVALID");
          expect(outcome.errorMessage).toContain("response_recovery_incomplete");
          expect(outcome.errorMessage).not.toContain("SECRET_E3");
          expect(outcome.sessionDirty).toBe(true);
          expect(outcome.outcomeUnknown).toBe(false);
          expect(outcome.partialContentMd).toBe("partial answer");
        }
      }

      // 4. exit 1: May not have been delivered -> outcomeUnknown=true, sessionDirty=true
      {
        const dir = join(root, "exit-1-unknown");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stderr.write("May not have been delivered: SECRET_MAYBE\\n"); process.exit(1);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e1u",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_TEMPORARILY_UNAVAILABLE");
          expect(outcome.errorMessage).toContain("delivery_outcome_unknown");
          expect(outcome.errorMessage).not.toContain("SECRET_MAYBE");
          expect(outcome.sessionDirty).toBe(true);
          expect(outcome.outcomeUnknown).toBe(true);
        }
      }

      // 5. exit 1: Not delivered -> sessionDirty=false, outcomeUnknown=false, send_not_delivered
      {
        const dir = join(root, "exit-1-not-delivered");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stderr.write("Not delivered: SECRET_NOT_DELIVERED\\n"); process.exit(1);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e1nd",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_TEMPORARILY_UNAVAILABLE");
          expect(outcome.errorMessage).toContain("send_not_delivered");
          expect(outcome.errorMessage).not.toContain("SECRET_NOT_DELIVERED");
          expect(outcome.sessionDirty).toBe(false);
          expect(outcome.outcomeUnknown).toBe(false);
        }
      }

      // 6. exit 1: Could not reach the musegadget service -> sessionDirty=false, outcomeUnknown=false, daemon_unreachable
      {
        const dir = join(root, "exit-1-unreachable");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stderr.write("Could not reach the musegadget service: SECRET_SOCK\\n"); process.exit(1);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e1unreach",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("PROVIDER_TEMPORARILY_UNAVAILABLE");
          expect(outcome.errorMessage).toContain("daemon_unreachable");
          expect(outcome.errorMessage).not.toContain("SECRET_SOCK");
          expect(outcome.sessionDirty).toBe(false);
          expect(outcome.outcomeUnknown).toBe(false);
        }
      }

      // 7. exit 1: stderr なし -> outcomeUnknown=true, sessionDirty=true, non_zero_exit
      {
        const dir = join(root, "exit-1-empty-stderr");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.exit(1);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e1empty",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("CLI_RESPONSE_INVALID");
          expect(outcome.errorMessage).toContain("non_zero_exit");
          expect(outcome.sessionDirty).toBe(true);
          expect(outcome.outcomeUnknown).toBe(true);
        }
      }

      // 8. exit 1: 未知文言の stderr -> outcomeUnknown=true, sessionDirty=true, non_zero_exit（文言非転記）
      {
        const dir = join(root, "exit-1-unknown-stderr");
        await mkdir(dir, { recursive: true });
        const binPath = await createStubMuse(dir, join(dir, "cap.jsonl"), {
          sendScript: `process.stderr.write("Unexpected daemon error: SECRET_UNKNOWN_E1\\n"); process.exit(1);`,
        });
        const adapter = new MuseGadgetAdapter({
          binaryPath: binPath,
          providerHome,
          trialRootDir,
          timeoutMs: 60_000,
          dedicatedStateDir: join(dir, "state"),
          dedicatedSocketPath: join(dir, "muse.sock"),
          expectedNodeId: "dedicated-node-01",
        });
        const outcome = await adapter.start({
          jobId: "job-m-e1unk",
          providerId: "muse_gadget",
          claim: makeClaim(),
        }).completion;
        expect(outcome.kind).toBe("failed");
        if (outcome.kind === "failed") {
          expect(outcome.errorCode).toBe("CLI_RESPONSE_INVALID");
          expect(outcome.errorMessage).toContain("non_zero_exit");
          expect(outcome.errorMessage).not.toContain("SECRET_UNKNOWN_E1");
          expect(outcome.sessionDirty).toBe(true);
          expect(outcome.outcomeUnknown).toBe(true);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("computes --wait and execution timeout within total time budget and fails before send when budget is insufficient", async () => {
    const defaultBudget = computeMuseTimeBudget(300_000);
    expect(defaultBudget).toEqual({
      waitSeconds: 265,
      executionTimeoutMs: 300_000,
    });
    expect(
      (defaultBudget?.waitSeconds ?? 0) * 1_000 +
        MUSE_SOCKET_TIMEOUT_MARGIN_MS +
        MUSE_EXECUTION_TIMEOUT_BUFFER_MS,
    ).toBeLessThanOrEqual(300_000);

    const minBudget = computeMuseTimeBudget(36_000);
    expect(minBudget).toEqual({
      waitSeconds: 1,
      executionTimeoutMs: 36_000,
    });
    expect(computeMuseTimeBudget(35_999)).toBeNull();

    const cappedBudget = computeMuseTimeBudget(900_000);
    expect(cappedBudget).toEqual({
      waitSeconds: MUSE_MAX_WAIT_SECONDS,
      executionTimeoutMs:
        MUSE_MAX_WAIT_SECONDS * 1_000 +
        MUSE_SOCKET_TIMEOUT_MARGIN_MS +
        MUSE_EXECUTION_TIMEOUT_BUFFER_MS,
    });
    expect(cappedBudget?.executionTimeoutMs).toBeLessThanOrEqual(900_000);

    const root = await mkdtemp(join(tmpdir(), "muse-budget-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath);

      // 既定 300,000 ms では --wait + 余裕（35秒）が総予算 300,000 ms 以内に収まる
      const defaultAdapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 300_000,
        dedicatedStateDir: join(root, "state"),
        dedicatedSocketPath: join(root, "muse.sock"),
        expectedNodeId: "dedicated-node-01",
      });
      const defaultOutcome = await defaultAdapter.start({
        jobId: "job-m-default-budget",
        providerId: "muse_gadget",
        claim: makeClaim(),
      }).completion;
      expect(defaultOutcome.kind).toBe("completed");
      const log = await readCapturedLog(captureLogPath);
      const sendEntry = log.find((entry) => entry.subcommand === "send-user-msg");
      const waitIdx = sendEntry?.argv.indexOf("--wait") ?? -1;
      const waitVal = waitIdx !== -1 ? Number(sendEntry?.argv[waitIdx + 1]) : NaN;
      expect(waitVal).toBeGreaterThanOrEqual(1);
      expect(waitVal).toBeLessThanOrEqual(265);
      expect(
        waitVal * 1_000 + MUSE_SOCKET_TIMEOUT_MARGIN_MS + MUSE_EXECUTION_TIMEOUT_BUFFER_MS,
      ).toBeLessThanOrEqual(300_000);

      await rm(captureLogPath, { force: true });

      // 小さい予算（35,000 ms）では送信前に準備失敗（insufficient_time_budget）
      const smallAdapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 35_000,
        dedicatedStateDir: join(root, "state"),
        dedicatedSocketPath: join(root, "muse.sock"),
        expectedNodeId: "dedicated-node-01",
      });
      const smallHandle = smallAdapter.start({
        jobId: "job-m-small-budget",
        providerId: "muse_gadget",
        claim: makeClaim(),
      });
      const smallOutcome = await smallHandle.completion;
      expect(smallHandle.pid).toBeUndefined();
      expect(smallOutcome.kind).toBe("failed");
      if (smallOutcome.kind === "failed") {
        expect(smallOutcome.errorCode).toBe("PROVIDER_CONFIG_INVALID");
        expect(smallOutcome.errorMessage).toContain("insufficient_time_budget");
        expect(smallOutcome.sessionDirty).toBe(false);
        expect(smallOutcome.outcomeUnknown).toBe(false);
      }
      expect(await readCapturedLog(captureLogPath)).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("escalates internal timeout from SIGTERM to SIGKILL when child ignores SIGTERM", async () => {
    const root = await mkdtemp(join(tmpdir(), "muse-sigkill-test-"));
    const captureLogPath = join(root, "capture.jsonl");
    const providerHome = join(root, "provider-home");
    const trialRootDir = join(root, "trials");
    await mkdir(providerHome, { recursive: true });

    try {
      const binPath = await createStubMuse(root, captureLogPath, {
        sendScript: `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
      });
      const adapter = new MuseGadgetAdapter({
        binaryPath: binPath,
        providerHome,
        trialRootDir,
        timeoutMs: 60_000,
        executionTimeoutMs: 2_000,
        timeoutKillGraceMs: 100,
        dedicatedStateDir: join(root, "state"),
        dedicatedSocketPath: join(root, "muse.sock"),
        expectedNodeId: "dedicated-node-01",
      });
      const outcome = await adapter.start({
        jobId: "job-m-sigkill",
        providerId: "muse_gadget",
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

  it("registers muse_gadget in createDefaultAdapters and resolves paths to absolute", () => {
    const config = loadConfig({
      WORKER_URL: "https://worker.example.com",
      RUNNER_AUTH_TOKEN: "tok",
      RUNNER_ID: "runner-1",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: "./state",
      RUNNER_TMP_DIR: "./tmp",
      MUSEGADGET_BIN: "./relative/musegadget",
      RUNNER_MUSEGADGET_STATE_DIR: "./relative/muse-state",
      RUNNER_MUSEGADGET_SOCKET_PATH: "./relative/muse.sock",
      RUNNER_MUSEGADGET_EXPECTED_NODE_ID: "dedicated-node-01",
      [PROXY_ENV_KEYS[0]]: "http://proxy.local:3128",
    });
    const resolved = resolveAdapterConfig(config);
    expect(resolved.musegadgetBin).toBe(resolve("./relative/musegadget"));
    expect(resolved.musegadgetStateDir).toBe(resolve("./relative/muse-state"));
    expect(resolved.musegadgetSocketPath).toBe(resolve("./relative/muse.sock"));
    expect(resolved.musegadgetExpectedNodeId).toBe("dedicated-node-01");

    const adapters = createDefaultAdapters(config);
    expect(adapters.has("muse_gadget")).toBe(true);
    expect(adapters.get("muse_gadget")?.providerId).toBe("muse_gadget");
  });
});
