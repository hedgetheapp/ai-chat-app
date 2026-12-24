import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionInput } from "./adapter";
import { CodexExecAdapter, type CodexExecAdapterOptions } from "./adapter-codex";
import { CodexAppServerAdapter } from "./adapter-codex-appserver";
import {
  serializeAuxiliaryContext,
  serializeCurrentTurn,
  serializeStructuredHistory,
  utf8ByteLength,
} from "./adapter-runtime";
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
const send=x=>console.log(JSON.stringify(x).replace(/\u2028/g,"\\u2028").replace(/\u2029/g,"\\u2029")); // server may omit jsonrpc
const notif=(method,params)=>send({method,params});
const end=(status,error)=>notif("turn/completed",{threadId:thread,turn:{id:turn,status,...(error?{error}:{})}});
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
 if(mode==="public-summary"){
   const notice=(m,v)=>notif(m,{...base,...v});
   notice("item/started",{item:{type:"reasoning",id:"r1",summary:[]}});
   notice("item/reasoning/summaryTextDelta",{itemId:"r1",summaryIndex:0,delta:"**Check"});
 }
 ok({turn:{id:turn}});
 notif("turn/started",{threadId:thread,turn:{id:turn,status:"inProgress"}});
 delta({...base,turnId:"old"},"wrong turn");delta({...base,threadId:"elsewhere"},"wrong thread");
 if(mode!=="early")delta(base,"答え");
 if(mode==="public-summary"||mode==="unpublished"){
   const notice=(m,v)=>notif(m,{...base,...v});
   const item=(m,id,summary,more={})=>notice(m,{item:{type:"reasoning",id,summary,...more}});
   const part=(itemId,summaryIndex,txt,over={})=>notice("item/reasoning/summaryTextDelta",{itemId,summaryIndex,delta:txt,...over});
   // Synthetic exclusion sentinels, never real model data.
   notice("item/reasoning/textDelta",{itemId:"x",delta:"NOT_PUBLIC"});
   item("item/completed","x",[],{content:["NOT_PUBLIC"],encrypted_content:"NOT_PUBLIC"});
   part("other",0,"NOT_THIS_TURN",{turnId:"previous"});
   part("other",0,"NOT_THIS_THREAD",{threadId:"other"});
   part("bad",-1,"INVALID");
   item("item/completed","bad",[{unexpected:"INVALID"}]);
   if(mode==="public-summary"){
     part("r1",0,"**\n日本語");
     notice("item/reasoning/summaryPartAdded",{itemId:"r1",summaryIndex:1});
     part("r1",1,"__Next__");
     item("item/completed","r1",["**Check**\n日本語","__Final__"],{content:["NOT_PUBLIC"]});
     item("item/completed","r1",["DUPLICATE"]);
     part("r1",1,"LATE");
     item("item/started","r2",[]);
     item("item/completed","r2",["*別項目*"]);
   }
 }
 if(mode==="die")return process.exit(2);
 if(mode==="failed")return end("failed");
 if(mode==="failed_unauthorized")return end("failed",{message:"Unauthorized",codexErrorInfo:"unauthorized"});
 if(mode==="failed_refresh")return end("failed",{message:"Your refresh token was already used. Please sign in again."});
 if(mode==="failed_usage")return end("failed",{message:"Usage limit reached",codexErrorInfo:"usageLimitExceeded"});
 if(mode==="failed_object_info")return end("failed",{message:"boom\nline2\twith control chars "+"z".repeat(300),codexErrorInfo:{httpConnectionFailed:{httpStatusCode:502}}});
 if(mode==="failed_nocode")return end("failed",{message:"something broke"});
 if(mode==="failed_unicode_separators")return end("failed",{message:"first\u0085second\u2028third\u2029fourth\u009b fifth"});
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
  it("sends only scoped cumulative public summaries; final steps use authoritative item snapshots", async () => {
    const a = adapter("public-summary");
    const onProgress = vi.fn();
    const out = await a.start({ ...input(), onProgress }).completion;
    expect(out).toMatchObject({ kind: "completed", contentMd: "答え\n" });
    expect(onProgress.mock.calls).toEqual([
      [{ kind: "public_summary", text: "Check" }],
      [{ kind: "public_summary", text: "Check 日本語" }],
      [{ kind: "public_summary", text: "Check 日本語 Next" }],
      [{ kind: "public_summary", text: "Check 日本語 Final", stepKind: "summary" }],
      [{ kind: "public_summary", text: "別項目", stepKind: "summary" }],
    ]);
    expect(calls("thread/start")).toMatchObject([
      { params: { config: { model_reasoning_summary: "detailed" } } },
    ]);
    expect(await a.start(input(true)).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("thread/start")).toHaveLength(1);
    expect(calls("turn/start")).toMatchObject([
      { params: { summary: "detailed", effort: "high" } },
      { params: { summary: "detailed", effort: "high" } },
    ]);
  });

  it.each(["normal", "unpublished"])(
    "keeps body and emits nothing without a public summary (%s)",
    async (mode) => {
      const onProgress = vi.fn();
      const out = await adapter(mode).start({ ...input(), onProgress }).completion;
      expect(out).toMatchObject({ kind: "completed", contentMd: "答え\n" });
      expect(onProgress).not.toHaveBeenCalled();
    },
  );

  it("finishes with no observer and isolates sync throws and async rejections", async () => {
    const a = adapter("public-summary");
    expect(await a.start(input()).completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
    });
    const onProgress = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("observer");
      })
      .mockRejectedValue(new Error("async observer"));
    expect(await a.start({ ...input(true), onProgress }).completion).toMatchObject({
      kind: "completed",
      contentMd: "答え\n",
    });
    expect(onProgress).toHaveBeenCalledTimes(5);
  });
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
  it.each([
    ["failed_unauthorized", "PROVIDER_AUTH_REQUIRED", "stage=collect reason=auth_required"],
    ["failed_refresh", "PROVIDER_AUTH_REQUIRED", "stage=collect reason=auth_required"],
    ["failed_usage", "CLI_RESPONSE_INVALID", "stage=collect reason=usage_limit_exceeded"],
  ])("classifies the turn error of a failed turn: %s", async (mode, errorCode, errorMessage) => {
    const outcome = await adapter(mode).start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode,
      errorMessage,
      sessionDirty: true,
      outcomeUnknown: false,
      partialContentMd: "答え",
    });
    expect(calls("turn/start")).toHaveLength(1);
  });
  it("reports provider_error and a single-line truncated detail for other turn errors", async () => {
    const outcome = await adapter("failed_object_info").start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "CLI_RESPONSE_INVALID",
      outcomeUnknown: false,
    });
    const message = outcome.kind === "failed" ? (outcome.errorMessage ?? "") : "";
    expect(message).toContain(
      "stage=collect reason=failed provider_error=httpConnectionFailed detail=",
    );
    expect(message).not.toContain("\n");
    expect(message).not.toContain("\t");
    const detail = message.split(" detail=")[1] ?? "";
    expect(detail).toHaveLength(200);
    expect(detail.startsWith("boomline2with control chars ")).toBe(true);
  });
  it("reports provider_error=none when the failed turn carries no codexErrorInfo", async () => {
    const outcome = await adapter("failed_nocode").start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "CLI_RESPONSE_INVALID",
      errorMessage: "stage=collect reason=failed provider_error=none detail=something broke",
      outcomeUnknown: false,
    });
  });
  it("strips C1 controls and Unicode line separators from the recorded detail", async () => {
    const outcome = await adapter("failed_unicode_separators").start(input()).completion;
    expect(outcome).toMatchObject({
      kind: "failed",
      errorCode: "CLI_RESPONSE_INVALID",
      outcomeUnknown: false,
    });
    const message = outcome.kind === "failed" ? (outcome.errorMessage ?? "") : "";
    // U+0085 (NEL), U+2028, U+2029 と C1 制御文字 U+009B は全て落ちる。
    expect(message).not.toContain("\u0085");
    expect(message).not.toContain("\u2028");
    expect(message).not.toContain("\u2029");
    expect(message).not.toContain("\u009b");
    expect(message).toBe(
      "stage=collect reason=failed provider_error=none detail=firstsecondthirdfourth fifth",
    );
    expect(message.split(/[\u2028\u2029\u0085]/u)).toHaveLength(1);
  });
  it("reuses the thread across another member's interleaved exchange and sends only the delta", async () => {
    const a = adapter();
    expect((await a.start(input()).completion).kind).toBe("completed");
    const next = input(true);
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
    expect(calls("thread/start")).toHaveLength(1);
    const turns = calls("turn/start");
    expect(turns).toHaveLength(2);
    expect(turns[1]?.params?.input?.[0]?.text).toBe(
      [
        serializeStructuredHistory([
          entry("ext1", 5, "other member question"),
          entry("ext2", 6, "other member answer", "other"),
        ]),
        serializeCurrentTurn(entry("m2", 4)),
      ].join("\n\n"),
    );
    expect(turns[1]?.params?.input?.[0]?.text).toContain("other member question");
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
    expect(calls("thread/start")).toHaveLength(1);
    const turns = calls("turn/start");
    expect(turns).toHaveLength(3);
    expect(turns[2]?.params?.input?.[0]?.text).toBe(serializeCurrentTurn(entry("m3", 8)));
  });
  it("does not reuse a thread whose absorbed request id is missing from prior", async () => {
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
    expect(calls("thread/start")).toHaveLength(2);
  });
  it("loads a session table written before appendedIds existed", async () => {
    const a = adapter();
    await a.start(input()).completion;
    await a.shutdown();
    const tablePath = join(home, "appserver-sessions.json");
    const table = JSON.parse(readFileSync(tablePath, "utf8"));
    const key = JSON.stringify(["c", "member"]);
    delete table.sessions[key].appendedIds;
    await writeFile(tablePath, JSON.stringify(table));
    const b = adapter();
    expect(await b.start(input(true)).completion).toMatchObject({
      kind: "completed",
      sessionOutcome: { mode: "reuse_provider_session" },
    });
    expect(calls("thread/resume")).toHaveLength(1);
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(saved.sessions[key].appendedIds).toEqual([]);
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
    const text = calls("turn/start")[0]?.params?.input?.[0]?.text ?? "";
    const history = text.slice(0, text.indexOf(serializeCurrentTurn(entry("m1", 3))));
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
    const key = JSON.stringify(["c", "member"]);
    const tablePath = join(home, "appserver-sessions.json");
    const saved = JSON.parse(readFileSync(tablePath, "utf8"));
    // 上限で落ちた ext1 は送信されていないので追記済みとして記録しない。
    expect(saved.sessions[key].appendedIds).toEqual(["ext2"]);
    const secondText = calls("turn/start")[1]?.params?.input?.[0]?.text ?? "";
    expect(secondText).toContain("[older history omitted: 1 entries]");
    expect(secondText).toContain("f".repeat(400));
    expect(secondText).not.toContain("e".repeat(400));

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
    const turns = calls("turn/start");
    expect(turns).toHaveLength(3);
    const thirdText = turns[2]?.params?.input?.[0]?.text ?? "";
    expect(thirdText).toContain("e".repeat(400));
    expect(thirdText).not.toContain("f".repeat(400));
    // 追記済み id は送信順ではなく正本の履歴順で記録される。
    expect(JSON.parse(readFileSync(tablePath, "utf8")).sessions[key].appendedIds).toEqual([
      "ext1",
      "ext2",
    ]);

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
    expect(calls("thread/start")).toHaveLength(1);
    const allTurns = calls("turn/start");
    expect(allTurns).toHaveLength(4);
    const fourthText = allTurns[3]?.params?.input?.[0]?.text ?? "";
    expect(fourthText).not.toContain("e".repeat(400));
    expect(fourthText).not.toContain("f".repeat(400));
  });
  it("records only the fresh entries that survived the cap and re-sends the dropped ones", async () => {
    const priorHistory = [entry("old", 1, "x".repeat(400)), entry("prior", 2, "y".repeat(400))];
    const full = utf8ByteLength(serializeStructuredHistory(priorHistory));
    // 履歴単体では 1 entry だけ落ちる上限（古い old が落ち、prior が残る）。
    const a = adapter("normal", { limits: { historyBytes: full - 1 } });
    const job = input();
    job.claim.confirmed_history = [...priorHistory, entry("m1", 3)];
    expect(await a.start(job).completion).toMatchObject({ kind: "completed" });
    const key = JSON.stringify(["c", "member"]);
    const tablePath = join(home, "appserver-sessions.json");
    const firstText = calls("turn/start")[0]?.params?.input?.[0]?.text ?? "";
    expect(firstText).toContain("[older history omitted: 1 entries]");
    expect(firstText).not.toContain("x".repeat(400));
    // 実際に送信した entry のみが作成時履歴として記録される。
    expect(JSON.parse(readFileSync(tablePath, "utf8")).sessions[key].creationPriorIds).toEqual([
      "prior",
    ]);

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
    expect(calls("thread/start")).toHaveLength(1);
    const turns = calls("turn/start");
    expect(turns).toHaveLength(2);
    const secondText = turns[1]?.params?.input?.[0]?.text ?? "";
    expect(secondText).toContain("x".repeat(400));
    expect(secondText).toContain(serializeCurrentTurn(entry("m2", 5)));
    const savedAfterDelta = JSON.parse(readFileSync(tablePath, "utf8"));
    expect(savedAfterDelta.sessions[key].creationPriorIds).toEqual(["prior"]);
    expect(savedAfterDelta.sessions[key].appendedIds).toEqual(["old"]);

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
    expect(calls("thread/start")).toHaveLength(1);
    const allTurns = calls("turn/start");
    expect(allTurns).toHaveLength(3);
    expect(allTurns[2]?.params?.input?.[0]?.text).toBe(serializeCurrentTurn(entry("m3", 7)));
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
    const text = calls("turn/start")[0]?.params?.input?.[0]?.text ?? "";
    const current = serializeCurrentTurn(entry("m1", 3));
    expect(text.endsWith(current)).toBe(true);
    const head = text.slice(0, text.length - current.length - 2);
    const auxText = serializeAuxiliaryContext(aux);
    expect(head.endsWith(auxText)).toBe(true);
    const history = head.slice(0, head.length - auxText.length - 2);
    expect(utf8ByteLength(history)).toBeLessThanOrEqual(limit - auxBytes);
    expect(history).toBe(serializeStructuredHistory(priorHistory, limit - auxBytes));
    expect(history).toContain("[older history omitted: 1 entries]");
    expect(history).not.toContain("x".repeat(600));
    expect(history).toContain("y".repeat(600));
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
