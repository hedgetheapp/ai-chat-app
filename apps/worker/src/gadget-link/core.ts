export const INSTANCE = "gadget-link:muse_gadget";
export type Phase = "S0" | "S1" | "S2";
export type Pair = { id: string; secret: string };
export type Access = { seat: Pair; viewer: Pair };
type MapValue = Record<string, unknown>;
export const dict = (v: unknown): v is MapValue =>
  !!v && typeof v === "object" && !Array.isArray(v);
const keys = (v: MapValue, k: string[]) =>
  Object.keys(v).length === k.length && k.every((x) => Object.hasOwn(v, x));
export const validId = (x: unknown): x is string =>
  typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x);
const pair = (v: unknown): v is Pair =>
  dict(v) &&
  keys(v, ["id", "secret"]) &&
  validId(v.id) &&
  typeof v.secret === "string" &&
  v.secret.length > 0 &&
  v.secret.length <= 4096 &&
  !/[^\x21-\x7e]/.test(v.secret);
export function parseAccess(v: unknown, seatId?: string, viewerId?: string): Access | null {
  if (
    !dict(v) ||
    !keys(v, ["seat", "viewer"]) ||
    !pair(v.seat) ||
    !pair(v.viewer) ||
    v.seat.id !== seatId ||
    v.viewer.id !== viewerId ||
    seatId === viewerId ||
    v.seat.secret === v.viewer.secret
  )
    return null;
  return { seat: v.seat, viewer: v.viewer };
}
export type Signal =
  | {
      type: "seat_job_wakeup";
      job_id: string;
      generation: number;
      request_sha256: string | null;
    }
  | { type: "seat_job_cancel"; job_id: string };
export function signal(raw: unknown): Signal | null {
  if (typeof raw !== "string" || raw.length > 2048 || raw === "tick") return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!dict(v) || !validId(v.job_id)) return null;
  if (v.type === "seat_job_cancel" && keys(v, ["type", "job_id"]))
    return { type: v.type, job_id: v.job_id };
  if (
    v.type !== "seat_job_wakeup" ||
    !keys(v, ["type", "job_id", "generation", "request_sha256"]) ||
    typeof v.generation !== "number" ||
    !Number.isSafeInteger(v.generation) ||
    v.generation < 0 ||
    !(
      v.request_sha256 === null ||
      (typeof v.request_sha256 === "string" && /^[0-9a-f]{64}$/.test(v.request_sha256))
    )
  )
    return null;
  return {
    type: v.type,
    job_id: v.job_id,
    generation: v.generation,
    request_sha256: v.request_sha256,
  };
}
export type Observed =
  | { kind: "unavailable" | "not_found" | "claimed" | "terminal" | "other" }
  | {
      kind: "queued";
      id: string;
      generation: number;
      originFingerprint: string;
      cancelRequested: boolean;
    };
export async function digest(s: string) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export const validFingerprint = (v: unknown): v is string =>
  typeof v === "string" && v.length === 64 && /^[0-9a-f]{64}$/.test(v);

export function classify(s: Extract<Signal, { type: "seat_job_wakeup" }>, r: Observed) {
  switch (r.kind) {
    case "claimed":
    case "terminal":
    case "other":
    case "not_found":
      return `pull_${r.kind}`;
    case "queued":
      break;
    default:
      return "pull_unavailable";
  }
  if (
    r.id !== s.job_id ||
    !Number.isSafeInteger(r.generation) ||
    r.generation < 0 ||
    !validFingerprint(r.originFingerprint) ||
    typeof r.cancelRequested !== "boolean" ||
    r.cancelRequested
  )
    return "pull_unavailable";
  if (r.generation !== s.generation) return "pull_generation";
  if (s.request_sha256 === null) return "pull_no_fingerprint";
  return s.request_sha256 === r.originFingerprint ? "shadow_match" : "pull_fingerprint";
}
export interface AlarmPort {
  getAlarm(): Promise<number | null>;
  setAlarm(n: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
export class DeadlineOwner {
  private tail: Promise<void> = Promise.resolve();
  constructor(
    private readonly sql: SqlStorage,
    private readonly clock: AlarmPort,
  ) {}
  set(k: string, at: number | null) {
    this.sql.exec(
      "INSERT INTO deadlines(k,at) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET at=excluded.at",
      k,
      at,
    );
  }
  earlier(k: string, at: number) {
    this.sql.exec(
      "INSERT INTO deadlines(k,at) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET at=min(coalesce(deadlines.at,excluded.at),excluded.at)",
      k,
      at,
    );
  }
  due(now: number) {
    return this.sql
      .exec<{ k: string; at: number }>("SELECT k,at FROM deadlines WHERE at<=? ORDER BY at,k", now)
      .toArray();
  }
  sync() {
    const run = async () => {
      const actual = await this.clock.getAlarm();
      const expected = this.sql
        .exec<{ at: number | null }>("SELECT MIN(at) AS at FROM deadlines")
        .one().at;
      if (expected === actual) return;
      if (expected === null) await this.clock.deleteAlarm();
      else await this.clock.setAlarm(expected);
    };
    this.tail = this.tail.then(run, run);
    return this.tail;
  }
}
export type Scan = {
  rows: number | null;
  items: number | null;
  more: boolean | null;
  ok: boolean;
};
export class Journal {
  constructor(private readonly sql: SqlStorage) {}
  setup() {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY CHECK(id=1),phase TEXT NOT NULL,ready INTEGER NOT NULL,backoff INTEGER NOT NULL,connected INTEGER)",
    );
    this.sql.exec("INSERT OR IGNORE INTO control VALUES(1,'S0',0,0,NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS deadlines(k TEXT PRIMARY KEY,at INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS metric(k TEXT PRIMARY KEY,n INTEGER NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS shadow(seq INTEGER PRIMARY KEY,at INTEGER NOT NULL,job TEXT NOT NULL,gen INTEGER,event TEXT NOT NULL,outcome TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS scans(seq INTEGER PRIMARY KEY,at INTEGER NOT NULL,ms INTEGER NOT NULL,rows_read INTEGER,items INTEGER,more INTEGER,ok INTEGER NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS spans(seq INTEGER PRIMARY KEY,opened INTEGER,closed INTEGER,observed INTEGER)",
    );
  }
  state() {
    return this.sql
      .exec<{
        phase: string;
        ready: number;
        backoff: number;
        connected: number | null;
      }>("SELECT phase,ready,backoff,connected FROM control WHERE id=1")
      .one();
  }
  bump(k: string) {
    this.sql.exec("INSERT INTO metric VALUES(?,1) ON CONFLICT(k) DO UPDATE SET n=n+1", k);
  }
  begin(s: Signal, now: number) {
    return this.sql
      .exec<{ seq: number }>(
        "INSERT INTO shadow(at,job,gen,event,outcome) VALUES(?,?,?,?,?) RETURNING seq",
        now,
        s.job_id,
        s.type === "seat_job_wakeup" ? s.generation : null,
        s.type,
        s.type === "seat_job_cancel" ? "cancel" : "received",
      )
      .one().seq;
  }
  settle(seq: number, outcome: string) {
    this.sql.exec("UPDATE shadow SET outcome=? WHERE seq=? AND outcome='received'", outcome, seq);
  }
  cancel(id: string) {
    this.sql.exec(
      "UPDATE shadow SET outcome='cancel_before_classification' WHERE job=? AND outcome='received'",
      id,
    );
  }
  scan(s: Scan, at: number, ms: number) {
    this.sql.exec(
      "INSERT INTO scans(at,ms,rows_read,items,more,ok) VALUES(?,?,?,?,?,?)",
      at,
      ms,
      s.rows,
      s.items,
      s.more === null ? null : +s.more,
      +s.ok,
    );
  }
  // Explicit columns and allowlisted tables only. Never receives custody or secret inputs.
  diag() {
    return {
      control: this.state(),
      metrics: this.sql.exec("SELECT k,n FROM metric").toArray(),
      deadlines: this.sql.exec("SELECT k,at FROM deadlines").toArray(),
      shadow: this.sql
        .exec("SELECT seq,at,job,gen,event,outcome FROM shadow ORDER BY seq DESC LIMIT 100")
        .toArray(),
      scans: this.sql
        .exec("SELECT seq,at,ms,rows_read,items,more,ok FROM scans ORDER BY seq DESC LIMIT 100")
        .toArray(),
      spans: this.sql
        .exec("SELECT seq,opened,closed,observed FROM spans ORDER BY seq DESC LIMIT 100")
        .toArray(),
    };
  }
}
export class Custody {
  constructor(private readonly sql: SqlStorage) {}
  setup() {
    this.sql.exec("CREATE TABLE IF NOT EXISTS custody(k TEXT PRIMARY KEY,v TEXT NOT NULL)");
  }
  store(a: Access) {
    for (const k of ["seat", "viewer"] as const) {
      this.sql.exec("INSERT INTO custody VALUES(?,?)", k + ".id", a[k].id);
      this.sql.exec("INSERT INTO custody VALUES(?,?)", k + ".secret", a[k].secret);
    }
  }
  read(k: "seat" | "viewer"): Pair {
    const get = (f: string) =>
      this.sql.exec<{ v: string }>("SELECT v FROM custody WHERE k=?", k + "." + f).one().v;
    return { id: get("id"), secret: get("secret") };
  }
}
