import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionInput } from "./adapter";
import { CodexExecAdapter, type CodexExecAdapterOptions } from "./adapter-codex";
import { CodexAppServerAdapter } from "./adapter-codex-appserver";
import { serializeCurrentTurn } from "./adapter-runtime";
import { loadConfig } from "./config";
import { createDefaultAdapters } from "./runner";
import type { HistoryEntry } from "./worker-api";

const fake = String.raw`#!${process.execPath}
const fs=require("node:fs"),path=require("node:path");
const log=x=>fs.appendFileSync(path.join(process.env.HOME,"calls"),JSON.stringify(x)+"\n");
const argv=process.argv.slice(2);
if(argv[0]==="--version"){console.log("codex-cli 0.174.0");process.exit(0)}
if(argv.join(" ")!=="app-server --listen stdio://"){log({method:"exec"});process.exit(1)}
log({method:"spawn",pid:process.pid,argv});
let next=0,nturn=0,thread,turn;
const mode=process.env.FAKE_CODEX_MODE;
const send=x=>console.log(JSON.stringify(x)); // server may omit jsonrpc
const notif=(method,params)=>send({method,params});
const end=status=>notif("turn/completed",{threadId:thread,turn:{id:turn,status}});
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const x=JSON.parse(line);log(x);
 const {method,params:p,id}=x;
 const ok=result=>send({id,result});
 const err=(code=-32000)=>send({id,error:{code,message:"test only"}});
 if(method==="initialize")return ok({userAgent:"mock"});
 if(method==="initialized")return;
 if(method==="thread/start"||method==="thread/resume"){
   if(method==="thread/resume"&&mode==="noresume")return err();
   if(method==="thread/resume"&&mode==="die_resume"&&!fs.existsSync(path.join(process.env.HOME,"die-once"))){
      fs.writeFileSync(path.join(process.env.HOME,"die-once"),"1");process.exit(2);
   }
   thread=p.threadId??("th-"+process.pid+"-"+(++next));
   return ok({thread:{id:thread},...(mode==="missing"?{}:{model:mode==="mismatch"?"other":p.model})});
 }
 if(method==="turn/interrupt"){
   ok({});if(mode==="lost")return process.exit(2);
   if(mode==="natural-completed"){
     notif("item/completed",{threadId:thread,turnId:turn,item:{type:"agentMessage",id:"answer",text:"答え\n"}});
     return end("completed");
   }
   if(mode==="natural-failed")return end("failed");
   if(mode!=="silent")end("interrupted");return;
 }
 if(method!=="turn/start")return;
 if(mode==="reject")return err(-32601);
 turn="turn-"+(++nturn);
 const base={threadId:thread,turnId:turn};
 const delta=(b,txt)=>notif("item/agentMessage/delta",{...b,itemId:"answer",delta:txt});
 if(mode==="early")delta(base,"答え");
 ok({turn:{id:turn}});
 notif("turn/started",{threadId:thread,turn:{id:turn,status:"inProgress"}});
 delta({...base,turnId:"old"},"wrong turn");delta({...base,threadId:"elsewhere"},"wrong thread");
 if(mode!=="early")delta(base,"答え");
 if(mode==="die")return process.exit(2);
 if(mode==="failed")return end("failed");
 if(["hold","silent","lost","timeout","natural-completed","natural-failed"].includes(mode))return;
 notif("thread/tokenUsage/updated",{...base,tokenUsage:{last:{inputTokens:7,outputTokens:2,reasoningOutputTokens:1,totalTokens:9}}});
 notif("item/completed",{...base,item:{type:"agentMessage",id:"answer",text:"答え\n"}});
 end("completed");
});
`;

let root: string, home: string, bin: string;
const workers: CodexAppServerAdapter[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codex-appserver-"));
  home = join(root, "home");
  bin = join(root, "codex");
  await mkdir(home);
  await writeFile(bin, fake, { mode: 0o700 });
});
afterEach(async () => {
  try {
    await Promise.all(workers.splice(0).map((a) => a.shutdown()));
  } finally {
    await rm(root, { force: true, recursive: true });
    vi.restoreAllMocks();
  }
});
function opts(s = "normal"): CodexExecAdapterOptions {
  return {
    binaryPath: bin,
    providerHome: home,
    trialRootDir: join(root, "trials"),
    timeoutMs: 5000,
    envExtras: [{ key: "FAKE_CODEX_MODE", value: s, reason: "test", source: "test" }],
  };
}
function adapter(s = "normal", over: Partial<CodexExecAdapterOptions> = {}) {
  const a = new CodexAppServerAdapter({ ...opts(s), ...over });
  workers.push(a);
  return a;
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
    providerId: "codex_exec",
    claim: {
      job: {
        id,
        conversation_id: "c",
        message_id: second ? "m2" : "m1",
        provider_id: "codex_exec",
        provider_key: "codex_exec",
        target_member_id: "member",
        job_type: "chat_reply",
        retry_policy: "at_least_once",
        effective_model: "gpt-6.3-astra",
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
  method: string;
  argv?: string[];
  params?: {
    cwd?: string;
    threadId?: string;
    turnId?: string;
    effort?: string;
    input?: { text: string }[];
  };
};
function calls(method: string): Call[] {
  const p = join(home, "calls");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .trimEnd()
    .split("\n")
    .map((l: string): Call => JSON.parse(l))
    .filter((x) => x.method === method);
}
async function until(fn: () => boolean) {
  const end = Date.now() + 3000;
  while (!fn() && Date.now() < end) await delay(10);
  expect(fn()).toBe(true);
}
describe("CodexAppServerAdapter", () => {
  it("initializes once; correlates early deltas and terminal; measures last usage and reuses exact history", async () => {
    const a = adapter("early", {
      documents: [{ id: "doc", displayName: "d", contentMd: "fixture-doc" }],
    });
    const first = input();
    first.claim.auxiliary_context = { root_message: entry("root", 0, "fixture-aux") };
    const h = a.start(first);
    expect(h.pid).toBeUndefined();
    expect(h.pgid).toBeUndefined();
    expect(await h.completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
      sessionOutcome: {
        mode: "fresh_with_history",
        actual_model: "gpt-6.3-astra",
        usage: { input_tokens: 7, output_tokens: 2, thinking_tokens: 1, total_tokens: 9 },
      },
    });
    expect(h.partialContent()).toBe("答え\n");
    expect(calls("spawn")).toMatchObject([{ argv: ["app-server", "--listen", "stdio://"] }]);
    expect(calls("initialize")).toHaveLength(1);
    expect(calls("initialized")).toHaveLength(1);
    expect(calls("thread/start")).toMatchObject([
      { params: { model: "gpt-6.3-astra", sandbox: "read-only", approvalPolicy: "never" } },
    ]);
    const cwd = calls("thread/start")[0]?.params?.cwd;
    expect(cwd).toBeTruthy();
    expect(readFileSync(join(cwd ?? "", "AGENTS.md"), "utf8")).toBe("member instructions");
    const next = input(true);
    next.claim.job.effective_effort = "low";
    expect(await a.start(next).completion).toMatchObject({
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    const turns = calls("turn/start");
    expect(turns).toHaveLength(2);
    const firstText = turns[0]?.params?.input?.[0]?.text;
    expect(firstText).toContain("fixture-aux");
    expect(firstText).toContain("fixture-doc");
    expect(firstText).toContain("prior");
    expect(turns[1]?.params).toMatchObject({
      effort: "low",
      input: [{ type: "text", text: serializeCurrentTurn(entry("m2", 4)) }],
    });
    expect(calls("thread/start")).toHaveLength(1);
    for (const f of ["appserver-host.json", "appserver-sessions.json"])
      expect(statSync(join(home, f)).mode & 0o777).toBe(0o600);
  });
  it("replaces isolated high and low units in current text before the fake receives a fresh turn", async () => {
    const a = adapter(),
      q = input();
    q.claim.confirmed_history[1] = entry("m1", 2, "left\uD83D/mid\uDE03/right");
    const out = await a.start(q).completion;
    expect(out).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
      sessionOutcome: { mode: "fresh_with_history" },
    });
    const turns = calls("turn/start");
    expect(turns).toHaveLength(1);
    const text = turns[0]?.params?.input?.[0]?.text;
    expect(text).toContain(serializeCurrentTurn(entry("m1", 2, "left\uFFFD/mid\uFFFD/right")));
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
  });
  it("preserves valid pairs and surrounding text exactly on the reused-session wire path", async () => {
    const a = adapter();
    expect(await a.start(input()).completion).toMatchObject({ kind: "completed" });
    const q = input(true),
      current = entry("m2", 4, "A\uD83D\uDE03\uD834\uDD1E/e\u0301/日本語");
    q.claim.confirmed_history[3] = current;
    expect(await a.start(q).completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    const turns = calls("turn/start");
    expect(turns).toHaveLength(2);
    expect(turns[1]?.params?.input?.[0]?.text).toBe(serializeCurrentTurn(current));
  });
  it.each(["model", "prior", "reply", "prompt"])(
    "rotates the session on %s divergence",
    async (k) => {
      const a = adapter();
      await a.start(input()).completion;
      const q = input(true);
      if (k === "model") q.claim.job.effective_model = "other-model";
      if (k === "prior") q.claim.confirmed_history[0] = entry("changed", 1);
      if (k === "reply") q.claim.confirmed_history[2] = entry("a1", 3, "changed", "member");
      if (k === "prompt") q.claim.job.effective_custom_prompt = null;
      expect(await a.start(q).completion).toMatchObject({
        sessionOutcome: { mode: "fresh_with_history", actual_model: q.claim.job.effective_model },
      });
      expect(calls("thread/start")).toHaveLength(2);
      if (k === "prompt")
        expect(existsSync(join(calls("thread/start")[1]?.params?.cwd ?? "", "AGENTS.md"))).toBe(
          false,
        );
    },
  );
  it.each(["normal", "noresume", "die_resume"])(
    "restarts host: %s; second input delivered exactly once",
    async (k) => {
      const a = adapter();
      await a.start(input()).completion;
      await a.shutdown();
      const b = adapter(k);
      const out = await b.start(input(true)).completion;
      expect(out).toMatchObject({
        kind: "completed",
        sessionOutcome: { mode: k === "normal" ? "reuse_provider_session" : "fresh_with_history" },
      });
      expect(calls("thread/resume")).toHaveLength(1);
      expect(calls("turn/start")).toHaveLength(2);
      expect(calls("thread/start")).toHaveLength(k === "normal" ? 1 : 2);
      if (k !== "normal")
        expect(calls("turn/start")[1]?.params?.input?.[0]?.text).toContain("prior");
    },
  );
  it.each(["mismatch", "missing"])("does not dispatch an unverified model: %s", async (k) => {
    const a = adapter(k);
    expect(await a.start(input()).completion).toMatchObject({
      kind: "failed",
      outcomeUnknown: false,
    });
    expect(calls("turn/start")).toHaveLength(0);
    expect(calls("exec")).toHaveLength(0);
  });
  it("rejects absent model before host startup", async () => {
    const q = input();
    q.claim.job.effective_model = "";
    expect(await adapter().start(q).completion).toMatchObject({
      kind: "failed",
      outcomeUnknown: false,
    });
    expect(calls("spawn")).toHaveLength(0);
  });
  it.each(["reject", "die"])("classifies dispatch and never resends via exec: %s", async (k) => {
    const a = adapter(k);
    const h = a.start(input());
    expect(await h.completion).toMatchObject({ kind: "failed", outcomeUnknown: k === "die" });
    expect(h.cancellationOutcomeUnknown?.()).toBe(k === "die");
    expect(calls("turn/start")).toHaveLength(1);
    expect(calls("exec")).toHaveLength(0);
  });
  it.each(["hold", "lost", "silent"])("interrupt requires matching terminal: %s", async (k) => {
    const a = adapter(k);
    const h = a.start(input());
    await until(() => h.partialContent() === "答え");
    const stop = await h.stop(100, 500);
    expect(stop).toBe(k === "hold" ? "exited" : "unconfirmed");
    const outcome = await h.completion;
    expect(outcome).toMatchObject({ kind: "failed", outcomeUnknown: k !== "hold" });
    if (k === "hold") expect(outcome).toMatchObject({ errorCode: "EXECUTION_STOPPED" });
    expect(h.isStopConfirmed?.()).toBe(k === "hold");
    expect(h.cancellationOutcomeUnknown?.()).toBe(k !== "hold");
    expect(calls("turn/interrupt")).toHaveLength(1);
    expect(calls("turn/start")).toHaveLength(1);
  });
  it.each([
    { mode: "normal", requestStop: false, expected: "completed" },
    { mode: "failed", requestStop: false, expected: "failed" },
    { mode: "natural-completed", requestStop: true, expected: "completed" },
    { mode: "natural-failed", requestStop: true, expected: "failed" },
  ])(
    "confirms exit and preserves the natural result: $mode",
    async ({ mode, requestStop, expected }) => {
      const a = adapter(mode);
      const h = a.start(input());
      if (requestStop) {
        await until(() => h.partialContent() === "答え");
        expect(await h.stop(1000, 500)).toBe("exited");
      }
      const outcome = await h.completion;
      expect(h.isStopConfirmed?.()).toBe(true);
      expect(await h.stop(0, 0)).toBe("exited");
      expect(h.cancellationOutcomeUnknown?.()).toBe(false);
      if (expected === "completed") {
        expect(outcome).toMatchObject({ kind: "completed", contentMd: "答え\n" });
        const table = JSON.parse(readFileSync(join(home, "appserver-sessions.json"), "utf8"));
        expect(table.sessions[JSON.stringify(["c", "member"])]).toMatchObject({
          turnCount: 1,
          absorbed: [{ messageId: "m1", responseMd: "答え\n" }],
        });
      } else {
        expect(outcome).toMatchObject({
          kind: "failed",
          errorCode: "CLI_RESPONSE_INVALID",
          errorMessage: "stage=collect reason=failed",
          outcomeUnknown: false,
        });
      }
      expect(calls("turn/interrupt")).toHaveLength(requestStop ? 1 : 0);
      expect(calls("turn/start")).toHaveLength(1);
    },
  );
  it("interrupts at the time budget without resending", async () => {
    const a = adapter("timeout", { timeoutMs: 1500 });
    const h = a.start(input());
    const out = await h.completion;
    expect(out).toMatchObject({ kind: "failed", errorCode: "CLI_TIMEOUT" });
    expect(calls("turn/interrupt")).toHaveLength(1);
    expect(calls("exec")).toHaveLength(0);
  });
  it("keeps an unknown residual owner, blocks start; checks again at shutdown without a first job", async () => {
    const old = {
      pid: 1024,
      procStartTicks: 5,
      startedAt: new Date().toISOString(),
      binaryPath: bin,
      binaryVersion: "0.174.0",
    };
    const record = join(home, "appserver-host.json");
    await writeFile(record, JSON.stringify(old));
    const sig = vi.fn();
    const ops = {
      probe: () => {},
      ticks: () => 5,
      argv: () => "/elsewhere\0app-server\0--listen\0stdio://\0",
      signal: sig,
    };
    const a = new CodexAppServerAdapter(opts(), ops);
    await expect(a.shutdown()).rejects.toThrow("prior_host_identity_unknown");
    const b = new CodexAppServerAdapter(opts(), ops);
    expect(await b.start(input()).completion).toMatchObject({
      kind: "failed",
      outcomeUnknown: false,
    });
    await expect(b.shutdown()).rejects.toThrow();
    expect(calls("spawn")).toHaveLength(0);
    expect(sig).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(old);
  });
  it("delegates a non-chat job synchronously; no host or turn", () => {
    const a = adapter();
    const q = input();
    q.claim.job.job_type = "organize";
    const sentinel = {
      completion: Promise.resolve({ kind: "failed" as const, errorCode: "fixture" }),
      partialContent: () => null,
      stop: async () => "exited" as const,
    };
    const fallback = vi.spyOn(CodexExecAdapter.prototype, "start").mockReturnValue(sentinel);
    expect(a.start(q)).toBe(sentinel);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(calls("spawn")).toHaveLength(0);
  });
  it("checks send limits before turn/start", async () => {
    const a = adapter("normal", { limits: { currentTurnBytes: 1 } });
    expect(await a.start(input()).completion).toMatchObject({ kind: "failed" });
    expect(calls("turn/start")).toHaveLength(0);
  });
  it("uses load-time flag or development env; OFF keeps original factory adapter", async () => {
    const env = {
      WORKER_URL: "https://example.invalid",
      RUNNER_AUTH_TOKEN: "fixture",
      RUNNER_ID: "r",
      RUNTIME_ENV_ID: "e",
      RUNNER_STATE_DIR: root,
      RUNNER_TMP_DIR: root,
      RUNNER_PROVIDER_HOMES_ROOT: home,
    };
    const c = loadConfig(env);
    expect(c.codexAppServerEnabled).toBe(false);
    expect(createDefaultAdapters(c).get("codex_exec")).toBeInstanceOf(CodexExecAdapter);
    expect(loadConfig({ ...env, RUNNER_CODEX_APPSERVER: "true" }).codexAppServerEnabled).toBe(true);
    await mkdir(join(home, "codex_exec"));
    await writeFile(join(home, "codex_exec", "appserver-enabled.flag"), "");
    expect(createDefaultAdapters(loadConfig(env)).get("codex_exec")).toBeInstanceOf(
      CodexAppServerAdapter,
    );
    expect(c.codexAppServerEnabled).toBe(false);
  });
});
