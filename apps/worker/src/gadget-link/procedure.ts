// Ports belong to the DO owner. Store operations are serializable CAS, not get-then-put.
export type Stage = "S0" | "S1" | "S2";
export type Signal = { job: string; generation: number; sha: string | null };
export type Candidate = {
  job: string;
  generation: number;
  originSha: string;
  conversation: string;
  pending: boolean;
  test: boolean;
};
export type Claim = {
  job_id: string;
  attempt_generation: number;
  lease_token: string;
  conversation_id: string;
};
export type Receipt = "accepted" | "undelivered" | "unknown" | "not_sent";
type Phase =
  | "claiming"
  | "claim_unknown"
  | "claim_refused"
  | "permission_denied"
  | "started"
  | "sending"
  | "accepted"
  | "undelivered"
  | "unknown"
  | "not_sent"
  | "completing"
  | "completed"
  | "unavailable";
export interface RecordStore {
  // OPEN only on verified complete custody + proven first use, or specific gadget
  // UNDELIVERED with no other explicit ban. An absent/unreadable database is NOT first use.
  // Reserve checks handoff, ban, logical terminal and generation, and inserts claiming atomically.
  reserve(job: string, generation: number, time: number): Promise<boolean>;
  // CAS expected phase and generation from the reservation. False for superseded or retired.
  move(job: string, generation: number, from: Phase, to: Phase, time: number): Promise<boolean>;
}
type J = Record<string, unknown>;
export interface Context {
  job: string;
  conversation: string;
  sizeStatus: string;
  data: unknown;
}
export interface Reader {
  // Candidate.originSha must come from the actual origin, never copied from the signal.
  candidate(job: string): Promise<Candidate | null>;
  context(claim: Claim): Promise<Context>;
  fingerprintOnly(claim: Claim): Promise<string | null>;
}
export type ClaimResult =
  | { kind: "ok"; claim: Claim }
  | { kind: "refused" | "permission" | "unknown" };
export interface Actor {
  claim(job: string, id: string): Promise<ClaimResult>;
  started(claim: Claim): Promise<boolean>;
  status(claim: Claim): Promise<J>;
  progress(claim: Claim, body: string): Promise<void>;
  complete(claim: Claim, body: string): Promise<"confirmed" | "refused" | "unknown">;
}
export interface Gate {
  stage: Stage;
  ready: boolean; // The owner aborts this captured epoch on ANY loss of authority, session, scope or stage.
  fence: AbortSignal;
}
export interface Turn {
  session: string;
  message: string;
  machineLine: string;
  events: AsyncIterable<TurnEvent>;
  close(): void;
  send(): Promise<Receipt>;
}
export type TurnEvent = {
  kind: "progress" | "final";
  job: string;
  generation: number;
  conversation: string;
  session: string;
  text: string;
};
// The installed canonical executor adapter prepares the per-request fresh token/line,
// reserves the canonical session and subscribes BEFORE send; it normalizes only
// correlated, validated assistant reply events; never infers a final from end-of-stream.
export interface Turns {
  prepare(c: Claim, ctx: Context, signal: AbortSignal): Promise<Turn | null>;
}
export function authorized(s: J, c: Claim, ctx: Context, now: number) {
  const exp = s.lease_expires_at;
  if (typeof exp !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(exp) || !(Date.parse(exp) > now))
    return false;
  return (
    s.job_id === c.job_id &&
    s.attempt_generation === c.attempt_generation &&
    s.is_current_holder === true &&
    s.status === "running" &&
    s.cancel_requested === false &&
    (!("writer_authorized" in s) || s.writer_authorized === true) &&
    ctx.job === c.job_id &&
    !!ctx.conversation &&
    ctx.conversation === c.conversation_id &&
    (!("conversation_id" in s) || s.conversation_id === ctx.conversation)
  );
}
export class Procedure {
  private busy = false;
  constructor(
    private reader: Reader,
    private actor: Actor,
    private records: RecordStore,
    private turns: Turns,
    private gate: () => Gate,
    private now: () => number,
    private generationMs: number,
    private pollMs: number,
  ) {
    if (
      !Number.isSafeInteger(generationMs) ||
      generationMs <= 0 ||
      !Number.isSafeInteger(pollMs) ||
      pollMs <= 0
    )
      throw Error("executor timing required");
  }
  async run(sig: Signal) {
    if (this.busy) return "busy";
    this.busy = true;
    try {
      return await this.one(sig);
    } catch {
      return "unconfirmed";
    } finally {
      this.busy = false;
    }
  }
  private async one(sig: Signal) {
    const g = this.gate(),
      r = await this.reader.candidate(sig.job);
    if (g.fence.aborted) return "stopped";
    if (g.stage === "S1" && !r?.test) return "out_of_scope";
    if (
      !r ||
      r.job !== sig.job ||
      !Number.isSafeInteger(sig.generation) ||
      sig.generation < 0 ||
      r.generation !== sig.generation ||
      !r.pending ||
      !r.conversation ||
      !sig.sha ||
      !/^[0-9a-f]{64}$/.test(sig.sha) ||
      r.originSha !== sig.sha
    )
      return "rescan";
    if (g.stage === "S0") return "shadow_match";
    const live = () => {
      const current = this.gate();
      return (
        !g.fence.aborted &&
        current.fence === g.fence &&
        current.ready &&
        current.stage === g.stage &&
        (g.stage === "S2" || (g.stage === "S1" && r.test))
      );
    };
    if (!live()) return "not_ready";
    const move = (from: Phase, to: Phase) =>
      this.records.move(sig.job, sig.generation, from, to, this.now());
    if (!(await this.records.reserve(sig.job, sig.generation, this.now()))) return "held";
    if (!live()) return "stopped";
    let got: ClaimResult;
    try {
      got = await this.actor.claim(sig.job, crypto.randomUUID());
    } catch {
      got = { kind: "unknown" };
    }
    if (!live()) return "stopped";
    if (got.kind !== "ok") {
      const out =
        got.kind === "refused"
          ? "claim_refused"
          : got.kind === "permission"
            ? "permission_denied"
            : "claim_unknown";
      await move("claiming", out);
      return out;
    }
    const c = got.claim;
    if (
      c.job_id !== r.job ||
      c.attempt_generation !== sig.generation + 1 ||
      !c.lease_token ||
      c.conversation_id !== r.conversation
    ) {
      await move("claiming", "claim_unknown");
      return "claim_unconfirmed";
    }
    if (!(await move("claiming", "started")) || !live()) return "stopped";
    if (!(await this.actor.started(c)) || !live()) return "unconfirmed";
    const ctx = await this.reader.context(c);
    if (!live()) return "stopped";
    if (ctx.sizeStatus === "reconstruction_unavailable") {
      await move("started", "unavailable");
      return "unavailable";
    }
    if (ctx.job !== r.job || ctx.conversation !== r.conversation) return "mismatch";
    const local = new AbortController();
    const signal = AbortSignal.any([g.fence, local.signal, AbortSignal.timeout(this.generationMs)]);
    const allowed = async () => {
      if (!live() || signal.aborted) return false;
      const s = await this.actor.status(c);
      return live() && !signal.aborted && authorized(s, c, ctx, this.now());
    };
    if (!(await allowed())) return "not_holder";
    const turn = await this.turns.prepare(c, ctx, signal);
    if (!turn) {
      await move("started", "not_sent");
      return "not_sent";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const collect = async () => {
      const it = turn.events[Symbol.asyncIterator]();
      let next = it.next();
      while (await allowed()) {
        let abort!: () => void;
        const interrupted = new Promise<"lost">((resolve) => {
          abort = () => resolve("lost");
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        });
        const tick = new Promise<"poll">((resolve) => {
          timer = setTimeout(() => resolve("poll"), this.pollMs);
        });
        const result = await Promise.race([next, tick, interrupted]).finally(() => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        });
        if (result === "poll") continue;
        if (result === "lost" || result.done || !(await allowed())) return;
        const e = result.value;
        if (
          e.job === c.job_id &&
          e.generation === c.attempt_generation &&
          e.conversation === ctx.conversation &&
          e.session === turn.session
        ) {
          const br = e.text.indexOf("\n");
          if (br > 0 && e.text.slice(0, br) === turn.machineLine) {
            const body = e.text.slice(br + 1);
            if (body.trim()) {
              if (e.kind === "final") return body;
              if (e.kind === "progress" && (await allowed())) await this.actor.progress(c, body);
            }
          }
        }
        next = it.next();
      }
    };
    try {
      if (!turn.machineLine || /[\r\n]/.test(turn.machineLine) || !turn.session)
        return "unconfirmed";
      if (!(await move("started", "sending")) || !(await allowed()) || !live() || signal.aborted)
        return "not_holder";
      let sent: Receipt;
      try {
        sent = await turn.send();
      } catch {
        sent = "unknown";
      }
      if (!live() || signal.aborted) return "stopped";
      if (!(await allowed())) return "not_holder";
      if (!["accepted", "undelivered", "unknown", "not_sent"].includes(sent)) sent = "unknown";
      if (!(await move("sending", sent))) return "held";
      if (sent !== "accepted") return sent;
      const body = await collect();
      if (!body || !live() || signal.aborted) return "unknown";
      await this.reader.fingerprintOnly(c); // diagnostics only, never substitute a later body
      if (
        !(await move("accepted", "completing")) ||
        !(await allowed()) ||
        !live() ||
        signal.aborted
      )
        return "not_holder";
      let a: "confirmed" | "refused" | "unknown";
      try {
        a = await this.actor.complete(c, body);
      } catch {
        return "complete_unknown";
      }
      if (!live() || signal.aborted) return "stopped";
      if (a !== "confirmed") return a === "refused" ? "complete_refused" : "complete_unknown";
      return (await move("completing", "completed")) ? "completed" : "unconfirmed";
    } finally {
      local.abort();
      clearTimeout(timer);
      turn.close();
    }
  }
}
