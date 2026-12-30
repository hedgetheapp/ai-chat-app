import type { RecordStore, Stage } from "./procedure";

type Phase = Parameters<RecordStore["move"]>[3];
export type Attempt = { job: string; generation: number; classification: Phase; at: number };
export type JobView = {
  historyComplete: boolean;
  alive: boolean;
  explicitBan: boolean;
  attempt?: Attempt;
};
export interface AttemptsDB {
  // Consistent cross-route import: includes old jobs and declares completeness only
  // after origin quiescence + full, verified transfer. Null is unknown, not clean.
  transact<T>(job: string, fn: (view: JobView | null, put: (a: Attempt) => void) => T): Promise<T>;
}
export class Attempts implements RecordStore {
  constructor(private db: AttemptsDB) {}
  reserve(job: string, generation: number, at: number) {
    return this.db.transact(job, (v, put) => {
      if (!v?.historyComplete || !v.alive || v.explicitBan) return false;
      const a = v.attempt;
      if (
        a &&
        (a.job !== job ||
          generation <= a.generation ||
          !["undelivered", "claim_refused", "claim_unknown", "unavailable"].includes(
            a.classification,
          ))
      )
        return false;
      put({ job, generation, classification: "claiming", at });
      return true;
    });
  }
  move(job: string, generation: number, from: Phase, to: Phase, at: number) {
    return this.db.transact(job, (v, put) => {
      if (
        !v?.historyComplete ||
        !v.alive ||
        v.explicitBan ||
        v.attempt?.job !== job ||
        v.attempt.generation !== generation ||
        v.attempt.classification !== from
      )
        return false;
      put({ job, generation, classification: to, at });
      return true;
    });
  }
}
export type Pair = { access: string; refresh: string; expiresAt: number };
export type Rotation = {
  state: "clean" | "uncertain" | "lost";
  version: string;
  pair: Pair;
  attempt?: string;
  at: number;
};
export interface CustodyDB {
  // secret-bearing fields must be protected by custody owner. fn is synchronous,
  // never calls the network, and may be re-evaluated by the transaction engine.
  transact<T>(
    fn: (current: Readonly<Rotation>, stage: Stage, put: (r: Rotation) => void) => T,
  ): Promise<T>;
}
type Answer = { type: "pair"; pair: Pair } | { type: "rejected" | "unknown" };
export class Custody {
  constructor(
    private db: CustodyDB,
    private refreshOnce: (old: Readonly<Pair>, signal: AbortSignal) => Promise<Answer>,
    private now: () => number = Date.now,
  ) {}
  async rotate(epoch: AbortSignal) {
    const attempt = crypto.randomUUID(),
      at = this.now();
    const ticket = await this.db.transact((r, stage, put) => {
      if (stage !== "S2" || epoch.aborted || r.state !== "clean") return null;
      put({ ...r, state: "uncertain", attempt, at });
      return { version: r.version, pair: { ...r.pair } };
    });
    if (!ticket) return "held";
    if (epoch.aborted) return "uncertain";
    let a: Answer;
    try {
      a = await this.refreshOnce(ticket.pair, epoch);
    } catch {
      return "uncertain";
    }
    if (epoch.aborted || a.type === "unknown") return "uncertain";
    // A compare failure or storage failure preserves the pre-dispatch uncertainty;
    // do not infer the old pair is usable and do not submit a second request.
    try {
      return await this.db.transact((r, stage, put) => {
        if (
          epoch.aborted ||
          stage !== "S2" ||
          r.version !== ticket.version ||
          r.attempt !== attempt ||
          r.state !== "uncertain"
        )
          return "uncertain";
        if (a.type === "rejected") {
          put({ ...r, state: "lost" });
          return "lost";
        }
        if (
          a.type !== "pair" ||
          !a.pair.access ||
          !a.pair.refresh ||
          !Number.isFinite(a.pair.expiresAt) ||
          a.pair.expiresAt <= this.now()
        )
          return "uncertain";
        put({ state: "clean", version: attempt, pair: { ...a.pair }, at: this.now() });
        return "rotated";
      });
    } catch {
      return "uncertain";
    }
  }
}
