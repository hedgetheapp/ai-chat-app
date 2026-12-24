// 2026-12-24 §3(b): the public verifier now precedes the binding hook. G2 run6 and the original branch table are historical. H4 was RELEASED on 2026-12-25: the positive fixtures (F0, F6-1) now assert the released behavior (binding pass -> session create -> cookie issuance); every negative fixture keeps its closed-form expectations (no protected writes, no session).
// G2 §6 順序観測を実測化する。レビュー必須1〜3に対応し、書込み試行、
// フックの観測署名、保存完了から応答での発行までを同じ履歴に記録する。
// D1 記録プロキシと fetch 差し替えを使い、分岐の直接観測・推論・静的情報を分ける。
// 記録は固定分類、相関名、順序、件数、成否のみ。SQL 本文、引数、行、URL、
// state、トークン、cookie 本文、個人識別値は記録しない。公開ゲートは変更しない。
import { betterAuth } from "better-auth";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { AdminDeps } from "../src/admin/core";
import { manageGoogle } from "../src/admin/google";
import { createAuth } from "../src/auth";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

// 候補が createAuth 経由で betterAuth へ渡す候補自身の関門2つ
// （user.validateUserInfo＝H の判定、databaseHooks.session.create.before＝F1／F2）を、
// テスト側のファクトリ差し替え（vi.mock）で包み、呼出しと戻り値の固定分類を
// handler の実行中に同じ履歴へ記録する計測点にする。候補の Google 取引そのものに
// 接続した観測であり、候補コードは無変更。本来のフックは引数・戻り値・例外を
// そのまま通す。計測の sink はテスト本体が差し込む（取引の外では記録しない）。
type HookName = "validate-user-info" | "session-create";
type HookOutcome =
  | "pass"
  | "google_denied"
  | "google_unavailable"
  | "other-error"
  | "abort"
  | "stamped"
  | "throw";
type HookEvent =
  | { kind: "hook-call"; hook: HookName }
  | { kind: "hook-decision"; hook: HookName; outcome: HookOutcome };

const hookSink = vi.hoisted(() => ({
  current: null as null | ((event: HookEvent) => void),
}));

vi.mock("better-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("better-auth")>();
  const emit = (event: HookEvent) => hookSink.current?.(event);
  const wrapValidate =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) =>
    async (...args: A): Promise<R> => {
      emit({ kind: "hook-call", hook: "validate-user-info" });
      try {
        const result = await fn(...args);
        const error = (result as { error?: unknown } | undefined)?.error;
        emit({
          kind: "hook-decision",
          hook: "validate-user-info",
          outcome:
            result === undefined
              ? "pass"
              : error === "google_denied"
                ? "google_denied"
                : error === "google_unavailable"
                  ? "google_unavailable"
                  : "other-error",
        });
        return result;
      } catch (e) {
        emit({ kind: "hook-decision", hook: "validate-user-info", outcome: "throw" });
        throw e;
      }
    };
  const wrapSessionCreate =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) =>
    async (...args: A): Promise<R> => {
      emit({ kind: "hook-call", hook: "session-create" });
      try {
        const result = await fn(...args);
        emit({
          kind: "hook-decision",
          hook: "session-create",
          outcome: result === false ? "abort" : result === undefined ? "pass" : "stamped",
        });
        return result;
      } catch (e) {
        emit({ kind: "hook-decision", hook: "session-create", outcome: "throw" });
        throw e;
      }
    };
  type Options = Parameters<typeof actual.betterAuth>[0];
  const betterAuthWrapped = (options: Options) => {
    const next: Options = { ...options };
    const user = options.user;
    if (user?.validateUserInfo) {
      next.user = { ...user, validateUserInfo: wrapValidate(user.validateUserInfo) };
    }
    const before = options.databaseHooks?.session?.create?.before;
    if (before) {
      next.databaseHooks = {
        ...options.databaseHooks,
        session: {
          ...options.databaseHooks?.session,
          create: {
            ...options.databaseHooks?.session?.create,
            before: wrapSessionCreate(before),
          },
        },
      };
    }
    return actual.betterAuth(next);
  };
  return { ...actual, betterAuth: betterAuthWrapped as typeof actual.betterAuth };
});

const testTimeout = 60_000;
const CLIENT_ID = "g2-dummy-client";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const CALLBACK = PUBLIC_ORIGIN + "/api/auth/callback/google";

type Sql = {
  op: "INSERT" | "UPDATE" | "DELETE" | "SELECT" | "OTHER";
  table: string | null;
};
type DbEvent = Sql & {
  kind: "db";
  db: "auth" | "app";
  changes: number | null;
  rows: number | null;
  ok: boolean;
};
type Observation =
  | DbEvent
  | HookEvent
  | { kind: "fetch"; target: "token" | "certs" | "other" }
  | { kind: "response"; status: number; endError: string | null; sessionCookie: boolean }
  | {
      kind: "note";
      note:
        | "sign-in-start"
        | "authorization-url-checked"
        | "callback-begin"
        | "callback-iss-present"
        | "session-create-call";
    };
type Entry = Observation & { seq: number; tx: string };
const history: Entry[] = [];
let active: string | undefined;
function log(event: Observation) {
  if (!active) throw new Error("G2 observation outside a transaction");
  history.push({ ...event, seq: history.length, tx: active });
}

// フック計測の sink。取引の外で発火した分は記録しない（全ての駆動は取引内で行う）。
hookSink.current = (event) => {
  if (active) log(event);
};

// 対象は候補の単文 SQL。FROM (SELECT ...) は最初に表名を伴う FROM まで進む。
function classify(sql: string): Sql {
  const text = sql.trimStart().replace(/'(?:''|[^'])*'/g, "''");
  const head = /^(insert\s+into|update|delete\s+from|select)\b/i.exec(text);
  if (!head) return { op: "OTHER", table: null };
  const op = head[0].split(/\s/)[0]?.toUpperCase() as Sql["op"];
  const name =
    op === "SELECT"
      ? /\bfrom\s+[["`]?([a-z_]\w*)\b/i.exec(text)
      : /^\s*[["`]?([a-z_]\w*)\b/i.exec(text.slice(head[0].length));
  return { op, table: name?.[1]?.toLowerCase() ?? null };
}

function delegate(target: object, key: PropertyKey) {
  const value = Reflect.get(target, key, target);
  return typeof value === "function" ? value.bind(target) : value;
}

function recordedDb(database: D1Database, db: DbEvent["db"]): D1Database {
  const originals = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: Sql }>();

  // 完了順を採る。例外は finally で記録後にそのまま伝播する。
  // batch は一括成否で、同じ完了点に属する文を入力順に並べる。
  async function execute<T>(statements: Sql[], call: () => Promise<T>, method?: string) {
    let ok = false;
    let changes: number | null = null;
    let rows: number | null = null;
    try {
      const result = await call();
      if (method === "run") changes = (result as D1Result).meta.changes ?? null;
      if (method === "all") rows = (result as D1Result).results.length;
      ok = method !== "batch" || (result as D1Result[]).every((r) => r.success);
      return result;
    } finally {
      for (const sql of statements) log({ kind: "db", db, ...sql, changes, rows, ok });
    }
  }

  function wrap(raw: D1PreparedStatement, sql: Sql): D1PreparedStatement {
    const proxy = new Proxy(raw, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (key === "run" || key === "all" || key === "first" || key === "raw") {
          return (...args: unknown[]) =>
            execute([sql], () => Reflect.apply(target[key], target, args), key);
        }
        return delegate(target, key);
      },
    }) as D1PreparedStatement;
    originals.set(proxy, { raw, sql });
    return proxy;
  }

  return new Proxy(database, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), classify(sql));
      if (key === "exec") return (sql: string) => execute([classify(sql)], () => target.exec(sql));
      if (key === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const parts = statements.map(
            (raw) =>
              originals.get(raw) ?? {
                raw,
                sql: { op: "OTHER" as const, table: null },
              },
          );
          return execute(
            parts.map((p) => p.sql),
            () => target.batch(parts.map((p) => p.raw)),
            "batch",
          );
        };
      }
      return delegate(target, key);
    },
  }) as D1Database;
}

const enc = new TextEncoder();
function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
type TestKey = { kid: string; privateKey: CryptoKey; jwk: Record<string, unknown> };
async function makeKey(kid: string): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("Expected an RSA key pair");
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}
async function mint(key: TestKey, claims: Record<string, unknown>): Promise<string> {
  const input =
    b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid })) +
    "." +
    b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, enc.encode(input));
  return input + "." + b64url(new Uint8Array(sig));
}

const realFetch = globalThis.fetch;
const tokenByCode = new Map<string, () => { status: number; body: Record<string, unknown> }>();
function installFetchStub(key: TestKey) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.href === TOKEN_URL) {
      log({ kind: "fetch", target: "token" });
      const body = init?.body;
      const text =
        typeof body === "string" || body instanceof URLSearchParams
          ? body.toString()
          : input instanceof Request
            ? await input.clone().text()
            : "";
      const reply = tokenByCode.get(new URLSearchParams(text).get("code") ?? "")?.();
      return reply
        ? Response.json(reply.body, { status: reply.status })
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (url.href === CERTS_URL) {
      log({ kind: "fetch", target: "certs" });
      return Response.json({ keys: [key.jwk] });
    }
    log({ kind: "fetch", target: "other" });
    throw new Error("Unexpected outbound fetch");
  }) as typeof fetch;
}
function tokenResponse(idToken: string) {
  return {
    status: 200,
    body: {
      access_token: "fixture-access-token",
      id_token: idToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid email profile",
    },
  };
}

const errors = new Set([
  "unable_to_get_user_info",
  "state_not_found",
  "state_mismatch",
  "state_invalid",
  "invalid_code",
  "account_not_linked",
  "signup_disabled",
  "google_denied",
  "google_unavailable",
]);

function issued(cookie: string) {
  const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
  if (!pair || !/(?:^|[.])session_token=.+$/i.test(pair) || pair.endsWith('=""')) return false;
  const age = attributes.find((a) => /^max-age=/i.test(a));
  if (age) return Number(age.slice(8)) > 0;
  const expires = attributes.find((a) => /^expires=/i.test(a));
  return !expires || Date.parse(expires.slice(8)) > Date.now();
}

function classifyResponse(res: Response) {
  const location = res.headers.get("Location");
  const error = location ? new URL(location, PUBLIC_ORIGIN).searchParams.get("error") : null;
  const cookies = res.headers.getSetCookie();
  return {
    status: res.status,
    endError:
      error === null ? null : errors.has(error.toLowerCase()) ? error.toLowerCase() : "other",
    sessionCookie: cookies.some(issued),
    cookieHeader: cookies.map((c) => c.split(";")[0]).join("; "),
  };
}

function response(res: Response) {
  const info = classifyResponse(res);
  log({
    kind: "response",
    status: info.status,
    endError: info.endError,
    sessionCookie: info.sessionCookie,
  });
  return info.cookieHeader;
}

// callback の拒否決定は、候補フック（validateUserInfo）の戻り値を包む計測点が
// handler の実行中に hook-decision 事件として記録する（応答取得とは独立）。
// ここでは応答事件だけを記録し、決定事件を応答から事後生成することはしない。
// ライブラリ内部で決まる拒否（state 系・invalid_code・先行拒否）は計測点が無く、
// 決定事件を持たない（derive で推論として区別する）。

function dbEvents(events: Entry[], op: Sql["op"], table: string, db: DbEvent["db"] = "auth") {
  return events.filter(
    (e): e is Entry & DbEvent => e.kind === "db" && e.db === db && e.op === op && e.table === table,
  );
}

function derive(events: Entry[]) {
  const end = events.findLast((e) => e.kind === "response");
  const endError = end?.endError ?? null;
  // 拒否決定の独立観測は、候補フックの計測点が handler 実行中に記録した
  // hook-decision 事件だけを数える。応答からの事後生成はしない。
  const hookDecision = events.findLast(
    (e) => e.kind === "hook-decision" && e.hook === "validate-user-info",
  );
  const sessionCreateCalls = events.filter(
    (e) => e.kind === "hook-call" && e.hook === "session-create",
  ).length;
  const count = (target: "token" | "certs" | "other") =>
    events.filter((e) => e.kind === "fetch" && e.target === target).length;
  const fetches = { token: count("token"), certs: count("certs"), other: count("other") };
  const protectedWrites = events.filter(
    (e) =>
      e.kind === "db" &&
      ((e.db === "auth" &&
        (e.table === "user" || e.table === "account" || e.table === "session")) ||
        (e.db === "app" && e.table === "app_users")) &&
      (e.op === "INSERT" || e.op === "UPDATE" || e.op === "DELETE"),
  ).length;

  // 開始時の verification 操作や管理処理の SELECT を callback の署名に混ぜない。
  const begin = events.findIndex((e) => e.kind === "note" && e.note === "callback-begin");
  const cb = begin < 0 ? [] : events.slice(begin);
  const saw = (op: Sql["op"], table: string, db: DbEvent["db"] = "auth") =>
    dbEvents(cb, op, table, db).length > 0;
  const authCheck = saw("SELECT", "google_prebinding");
  const appCheck = saw("SELECT", "app_users", "app");
  const binding = authCheck && appCheck;
  const direct: string[] = [];
  const inferred: string[] = [];
  const staticOnly: string[] = [];
  let hook = "n/a";
  let rejection: string | null = null;
  if (begin >= 0) {
    // direct は URL の検査完了、SQL、fetch の実測。B9/F は試行までを示す。
    if (events.some((e) => e.kind === "note" && e.note === "authorization-url-checked")) {
      direct.push("S1", "S2");
    }
    const state = saw("SELECT", "verification") || saw("DELETE", "verification");
    const token = cb.some((e) => e.kind === "fetch" && e.target === "token");
    const account = saw("SELECT", "account");
    if (state) direct.push("B2");
    if (token) direct.push("B5c");
    if (account) direct.push("B8a");
    if (binding) direct.push("H3");
    if (saw("INSERT", "session")) direct.push("B9/F");

    // derived は後段の署名または固有の終端から推論。static は内部処理の参照のみ。
    // iss 付きで交換に至っても B5a の内部比較自体は観測できない。
    if (state || token) inferred.push("B1");
    if (token) {
      if (!state) inferred.push("B2");
      inferred.push("B3", "B4");
      staticOnly.push("B5a", "B5b");
    }
    if (account || binding) {
      staticOnly.push("B5d");
      inferred.push("B5e", "B7");
    }
    // H3 は照合 SQL 2本の観測名。firstAllowedBinding の SQL 前の
    // return null と H1/H2 の拒否は、この署名では識別できない。
    if (binding) {
      inferred.push("B8b", "H1", "H2");
      hook = "H3 reached";
      if (endError === "google_denied") {
        hook = "H3 denied";
        rejection = "H3";
      } else if (endError === "google_unavailable") {
        hook = "H3 passed, H4 denied";
        inferred.push("H4");
        rejection = "H4";
      }
    } else if (endError === "google_denied") {
      inferred.push("B8b");
      hook = "H3 pre-query guard denied";
      rejection = "H3-guard";
    } else {
      hook = "not reached (prior rejection)";
      if (endError === "account_not_linked") rejection = "B8c";
      else if (endError === "signup_disabled") rejection = "B8d";
      else if (endError === "invalid_code") rejection = "B5c";
      else if (endError?.startsWith("state_")) rejection = state ? "B2" : "B1";
      if (rejection && !direct.includes(rejection)) inferred.push(rejection);
    }
  }
  // 拒否位置の帰属は従来どおり実測署名からの導出。拒否決定の順序観測は
  // hookDecision（H 分岐のみ実観測、それ以外は null＝推論）で別に持つ。
  return {
    hook,
    branches: { direct, derived: inferred, static: staticOnly },
    fetches,
    authCheck,
    appCheck,
    binding,
    rejection,
    endError,
    hookOutcome: hookDecision?.outcome ?? null,
    decisionSeq: hookDecision?.seq ?? null,
    sessionCreateCalls,
    responseSeq: end?.seq ?? null,
    status: end?.status ?? null,
    sessionCookie: end?.sessionCookie ?? null,
    protectedWrites,
  };
}

describe("G2 §6 Google code path and measurement controls", {
  concurrent: false,
  shuffle: false,
}, () => {
  let h: Harness;
  let env: Harness["env"];
  let deps: AdminDeps;
  let genuineKey: TestKey, forgedKey: TestKey;
  let userId: string;
  const mail = "g2-owner@example.test",
    sub = "g2-subject-1",
    otherSub = "g2-subject-unknown",
    grant = "g2-grant",
    app = "app-g2-id";
  const password = "not-real-test-only-password";

  async function snapshot() {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of ["user", "account", "session", "google_prebinding", "google_verified_grant"]) {
      out[t] = (await h.authDb.prepare("SELECT * FROM " + t + " ORDER BY 1").all())
        .results as Record<string, unknown>[];
    }
    out.app_users = (await h.appDb.prepare("SELECT * FROM app_users ORDER BY 1").all())
      .results as Record<string, unknown>[];
    return out;
  }
  function diffOps(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
  ) {
    const byId = (rows: Record<string, unknown>[]) =>
      new Map(rows.map((r) => [String(r.id), JSON.stringify(r)]));
    const u0 = byId(before.user ?? []),
      u1 = byId(after.user ?? []);
    const a0 = byId(before.account ?? []),
      a1 = byId(after.account ?? []);
    const s0 = byId(before.session ?? []),
      s1 = byId(after.session ?? []);
    const p0 = byId(before.app_users ?? []),
      p1 = byId(after.app_users ?? []);
    return {
      userCreate: [...u1.keys()].filter((k) => !u0.has(k)).length,
      accountInsert: [...a1.keys()].filter((k) => !a0.has(k)).length,
      accountUpdate: [...a1.keys()].filter((k) => a0.has(k) && a0.get(k) !== a1.get(k)).length,
      accountDelete: [...a0.keys()].filter((k) => !a1.has(k)).length,
      sessionInsert: [...s1.keys()].filter((k) => !s0.has(k)).length,
      appUsersInsert: [...p1.keys()].filter((k) => !p0.has(k)).length,
      appUsersDelete: [...p0.keys()].filter((k) => !p1.has(k)).length,
    };
  }
  function baseClaims(overrides: Record<string, unknown> = {}) {
    const nowS = Math.floor(Date.now() / 1000);
    return {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub,
      email: mail,
      email_verified: true,
      name: "G2 Owner",
      picture: "https://example.test/p.png",
      iat: nowS - 10,
      exp: nowS + 3600,
      ...overrides,
    };
  }

  const records: {
    fixture: string;
    events: Entry[];
    derived: ReturnType<typeof derive>;
    auxDiff: ReturnType<typeof diffOps>;
  }[] = [];

  async function measure<T>(fixture: string, run: () => Promise<T>) {
    const before = await snapshot();
    if (active || records.some((r) => r.fixture === fixture)) throw new Error("G2 tx overlap");
    const mark = history.length;
    active = fixture;
    let result: T;
    let record: (typeof records)[number];
    let sameSessions: boolean;
    try {
      result = await run();
    } finally {
      active = undefined;
      const after = await snapshot();
      const events = history.slice(mark);
      record = { fixture, events, derived: derive(events), auxDiff: diffOps(before, after) };
      records.push(record);
      sameSessions = JSON.stringify(before.session) === JSON.stringify(after.session);
    }
    // Certificate access is measured separately from the token endpoint.
    if (record.derived.fetches.token === 0 || record.derived.endError === "invalid_code") {
      expect(record.derived.fetches.certs).toBe(0);
    } else {
      expect(record.derived.fetches.certs).toBeGreaterThan(0);
    }
    expect(record.derived.fetches.other).toBe(0);
    return { ...record, result, sameSessions };
  }

  function write(events: Entry[], op: Sql["op"], table: string, ok = true) {
    const matches = dbEvents(events, op, table);
    expect(matches).toHaveLength(1);
    const event = matches[0];
    if (!event) throw new Error("Missing G2 write");
    expect(event.ok).toBe(ok);
    return event;
  }

  beforeAll(async () => {
    h = await createHarness();
    env = {
      ...h.env,
      AUTH_DB: recordedDb(h.authDb, "auth"),
      APP_DB: recordedDb(h.appDb, "app"),
      GOOGLE_CLIENT_ID: CLIENT_ID,
      GOOGLE_CLIENT_SECRET: "g2-dummy-secret",
    };
    genuineKey = await makeKey("g2-genuine");
    // Independent ephemeral test signing material under the same fixture key identifier.
    forgedKey = await makeKey("g2-genuine");
    installFetchStub(genuineKey);
    deps = {
      env,
      store: { read: async () => ({ operations: [] }) } as unknown as AdminDeps["store"],
      now: () => Date.now(),
    };
    // 初回の credential 作成を PC4 の Google リンク追加と混同しない。
    await measure("setup", async () => {
      const { user } = await createAuth(env, { allowSignUp: true }).api.signUpEmail({
        body: { email: mail, password, name: "G2 Owner" },
      });
      userId = user.id;
      const when = new Date().toISOString();
      await env.APP_DB.prepare(
        "INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
        .bind(app, userId, "G2 Owner", when, when)
        .run();
      await env.AUTH_DB.prepare(
        "INSERT INTO google_verified_grant(id,origin,audience,sub,approvedEmail,authUserId,appUserId,validUntilMs) VALUES(?,?,?,?,?,?,?,?)",
      )
        .bind(grant, PUBLIC_ORIGIN, CLIENT_ID, sub, mail, userId, app, Date.now() + 3_600_000)
        .run();
    });
    const registration = await measure("PC4-register", () =>
      manageGoogle(deps, "google-register", grant),
    );
    expect(registration.result).toBe("registered");
    write(registration.events, "INSERT", "account");
    write(registration.events, "INSERT", "google_prebinding");
    // PC8 の所有変更対照の対象行は計測の外（生 DB）で用意する。
    // 移転先の user 行は単一ユーザ前提を壊すため、ここでは作らず PC8 の試験内で出し入れする。
    const now8 = Date.now();
    await h.authDb
      .prepare(
        "INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
      )
      .bind("pc8-account-row", "pc8-account-row", "synthetic", userId, now8, now8)
      .run();
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    tokenByCode.clear();
    console.log("G2-HISTORY-RECORDS " + JSON.stringify(records));
    await h?.dispose();
  }, 120_000);

  function post(path: string, body: object, cookie?: string) {
    return new Request(PUBLIC_ORIGIN + "/api/auth/" + path, {
      method: "POST",
      headers: {
        Origin: PUBLIC_ORIGIN,
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function drive(
    fixture: string,
    code: string,
    mode?: "missing" | "mismatch",
    opts?: { positive?: boolean },
  ) {
    const { events, derived } = await measure(fixture, async () => {
      const auth = createAuth(env, { googleCallback: true });
      const url = new URL(CALLBACK);
      url.searchParams.set("code", code);
      const headers = new Headers();
      // F7（mode "missing"）も通常開始を通し、callback の state パラメータだけを欠落させる。
      log({ kind: "note", note: "sign-in-start" });
      const start = await auth.handler(
        post("sign-in/social", {
          provider: "google",
          callbackURL: PUBLIC_ORIGIN + "/login?g=ok",
          errorCallbackURL: PUBLIC_ORIGIN + "/login?g=failed",
          disableRedirect: true,
        }),
      );
      headers.set("Cookie", response(start));
      expect(start.status).toBe(200);
      const authUrl = new URL(((await start.json()) as { url: string }).url);
      expect(authUrl.origin + authUrl.pathname).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth",
      );
      const params = authUrl.searchParams;
      expect(params.get("redirect_uri")).toBe(CALLBACK);
      expect(params.get("code_challenge_method")).toBe("S256");
      expect(Boolean(params.get("code_challenge"))).toBe(true);
      expect(params.get("scope")?.split(/\s+/)).toContain("openid");
      expect(params.has("nonce")).toBe(false);
      const state = params.get("state");
      if (!state) throw new Error("Missing authorization state");
      log({ kind: "note", note: "authorization-url-checked" });
      if (mode !== "missing") {
        url.searchParams.set("state", mode === "mismatch" ? "bogus-state-value" : state);
      }
      log({ kind: "note", note: "callback-begin" });
      if (url.searchParams.has("iss")) log({ kind: "note", note: "callback-iss-present" });
      // Better Auth の state エラーは入力を stderr に含むため、callback 中だけ抑止する。
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        response(await auth.handler(new Request(url, { headers })));
      } finally {
        stderr.mockRestore();
      }
    });
    // H4 開放後の形：陽性フィクスチャ（事前対応と一致する検証済み所有者）は
    // セッション作成と cookie 発行まで進む。それ以外は従来どおり保護対象書込み0。
    if (opts?.positive) {
      expect(derived.protectedWrites).toBeGreaterThan(0);
      expect(events.some((e) => e.kind === "response" && e.sessionCookie)).toBe(true);
    } else {
      expect(derived.protectedWrites).toBe(0);
      expect(events.some((e) => e.kind === "response" && e.sessionCookie)).toBe(false);
    }
    expect(derived.status).toBe(302);
    expect(derived.fetches.token).toBe(mode === "missing" || mode === "mismatch" ? 0 : 1);
    expect(derived.authCheck).toBe(derived.appCheck);
    // session 作成フックの計測点は候補の取引に接続されている（接続の陽性対照は
    // PC2＝実呼出しの捕捉、PC9＝中止の捕捉）。陰性取引では呼出し0件、陽性取引では1件。
    expect(derived.sessionCreateCalls).toBe(opts?.positive ? 1 : 0);
    // H 分岐の拒否（google_denied／google_unavailable）は候補フックの決定事件として
    // 応答取得とは独立に観測され、応答事件より前に付く。それ以外の拒否
    // （state 系・invalid_code・先行拒否）は計測点が無く、決定事件を持たない。
    // 陽性取引ではフックの pass 決定が応答事件より前に観測される。
    if (opts?.positive) {
      expect(derived.hookOutcome).toBe("pass");
      const d = derived.decisionSeq;
      const r = derived.responseSeq;
      if (d === null || r === null) throw new Error("Missing hook decision observation");
      expect(d).toBeLessThan(r);
    } else if (derived.endError === "google_denied" || derived.endError === "google_unavailable") {
      expect(derived.hookOutcome).toBe(derived.endError);
      const d = derived.decisionSeq;
      const r = derived.responseSeq;
      if (d === null || r === null) throw new Error("Missing hook decision observation");
      expect(d).toBeLessThan(r);
    } else {
      expect(derived.hookOutcome).toBeNull();
      expect(derived.decisionSeq).toBeNull();
    }
    return derived;
  }

  async function signed(
    fixture: string,
    claims: Record<string, unknown> = {},
    key = genuineKey,
    opts?: { positive?: boolean },
  ) {
    const code = "code-" + fixture.toLowerCase();
    const reply = tokenResponse(await mint(key, baseClaims(claims)));
    tokenByCode.set(code, () => reply);
    return drive(fixture, code, undefined, opts);
  }

  test(
    "Verified owner reaches binding; invalid fixtures terminate before account lookup",
    async () => {
      const ok = await signed("F0", {}, genuineKey, { positive: true });
      expect(ok).toMatchObject({
        binding: true,
        endError: null,
        sessionCookie: true,
        sessionCreateCalls: 1,
      });
      expect(ok.protectedWrites).toBeGreaterThan(0);
      expect(ok.fetches.certs).toBeGreaterThan(0);
      const now = Math.floor(Date.now() / 1000);
      for (const [fixture, claims] of [
        ["F1", {}],
        ["F2", { aud: "not-this-test-client" }],
        ["F3", { iss: "https://other-issuer.invalid" }],
        ["F4", { iat: now - 7200, exp: now - 3600 }],
        ["F5", { nonce: "unexpected-in-this-fixture" }],
      ] as const) {
        const r = await signed(fixture, claims, fixture === "F1" ? forgedKey : genuineKey);
        expect(r.fetches.certs, fixture).toBeGreaterThan(0);
        expect(r, fixture).toMatchObject({
          endError: "unable_to_get_user_info",
          binding: false,
          hookOutcome: null,
          sessionCookie: false,
          protectedWrites: 0,
          sessionCreateCalls: 0,
        });
        const events = records.find((row) => row.fixture === fixture)?.events;
        expect(Boolean(events)).toBe(true);
        expect(events?.filter((ev) => ev.kind === "hook-call")).toHaveLength(0);
        expect(dbEvents(events ?? [], "SELECT", "account")).toHaveLength(0);
      }
    },
    testTimeout,
  );

  test(
    "F6 exchange the same code twice with separate states",
    async () => {
      const reply = tokenResponse(await mint(genuineKey, baseClaims()));
      let uses = 0;
      tokenByCode.set("code-f6", () =>
        ++uses === 1 ? reply : { status: 400, body: { error: "invalid_grant" } },
      );
      expect(await drive("F6-1", "code-f6", undefined, { positive: true })).toMatchObject({
        binding: true,
        endError: null,
        sessionCookie: true,
        sessionCreateCalls: 1,
      });
      expect(await drive("F6-2", "code-f6")).toMatchObject({
        binding: false,
        endError: "invalid_code",
      });
      expect(uses).toBe(2);
    },
    testTimeout,
  );

  test(
    "F7 missing state",
    async () => {
      const r = await drive("F7", "code-f7", "missing");
      expect(r).toMatchObject({ binding: false, endError: "state_not_found" });
    },
    testTimeout,
  );

  test(
    "F8 mismatched state",
    async () => {
      const r = await drive("F8", "code-f8", "mismatch");
      expect(r.binding).toBe(false);
      expect(["state_not_found", "state_mismatch", "state_invalid"]).toContain(r.endError);
    },
    testTimeout,
  );

  for (const [fixture, claims, binding, endError] of [
    ["F9", { email_verified: false }, false, "google_denied"],
    ["F10", { sub: otherSub }, false, "account_not_linked"],
    ["F11", { email: "stranger@example.test" }, true, "google_denied"],
    ["F12", { sub: otherSub, email: "nobody@example.test" }, false, "signup_disabled"],
  ] as const) {
    test(
      fixture + " binding queries and terminal error",
      async () => {
        const r = await signed(fixture, claims);
        expect(r.endError).toBe(endError);
        expect(r.binding).toBe(binding);
      },
      testTimeout,
    );
  }

  // F14 historical observation belongs to run6. Its callback-issuer experiment is not a
  // passing assertion or a supported path of this candidate. Production admission stays held.

  test(
    "PC4-revoke then F13 genuine token with revoked binding",
    async () => {
      const revoke = await measure("PC4-revoke", () => manageGoogle(deps, "google-revoke", grant));
      expect(revoke.result).toBe("revoked");
      expect(write(revoke.events, "UPDATE", "google_prebinding").changes).toBe(1);
      expect(await signed("F13")).toMatchObject({ binding: true, endError: "google_denied" });
    },
    testTimeout,
  );

  async function signIn() {
    return response(
      await createAuth(env).handler(post("sign-in/email", { email: mail, password })),
    );
  }
  async function signOut(cookie: string) {
    response(await createAuth(env).handler(post("sign-out", {}, cookie)));
  }

  test(
    "PC2 session save before cookie issuance, PC3 sign-out",
    async () => {
      const login = await measure("PC2", signIn);
      const saved = write(login.events, "INSERT", "session");
      // 陽性対照：候補 createAuth の実取引で session 作成フックの呼出しが
      // 計測点に捕捉され、保存（INSERT）より前に付く＝計測点の接続の直接示し。
      const createCall = login.events.find(
        (e) => e.kind === "hook-call" && e.hook === "session-create",
      );
      if (!createCall) throw new Error("Missing session-create call observation");
      expect(createCall.seq).toBeLessThan(saved.seq);
      const issued = login.events.find((e) => e.kind === "response");
      expect(issued).toMatchObject({ tx: saved.tx, status: 200, sessionCookie: true });
      expect(saved.changes ?? saved.rows).toBe(1);
      expect(saved.seq).toBeLessThan(issued?.seq ?? -1);
      expect(login.auxDiff.sessionInsert).toBe(1);
      const logout = await measure("PC3", () => signOut(login.result));
      expect(logout.derived).toMatchObject({ status: 200, sessionCookie: false });
      write(logout.events, "DELETE", "session");
    },
    testTimeout,
  );

  test(
    "PC5 both session writes survive cancellation in the diff",
    async () => {
      const r = await measure("PC5", async () => signOut(await signIn()));
      const created = write(r.events, "INSERT", "session");
      const deleted = write(r.events, "DELETE", "session");
      expect(created.seq).toBeLessThan(deleted.seq);
      expect(r.auxDiff.sessionInsert).toBe(0);
      expect(r.sameSessions).toBe(true);
    },
    testTimeout,
  );

  // PC1 は単一ユーザーを前提とする全 Google 取引の後に実行する。
  test(
    "PC1 sign-up records user creation and account insertion",
    async () => {
      const r = await measure("PC1", async () => {
        await createAuth(env, { allowSignUp: true }).api.signUpEmail({
          body: { email: "second@example.test", password, name: "Second Owner" },
        });
      });
      write(r.events, "INSERT", "user");
      write(r.events, "INSERT", "account");
    },
    testTimeout,
  );

  // PC6・PC7 は保存層の隔離計測対照。Google 経路の F 成立を示さない。
  test(
    "PC6 isolated storage control: trigger abort remains visible",
    async () => {
      const r = await measure("PC6", async () => {
        const now = Date.now();
        await expect(
          env.AUTH_DB.prepare(
            "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId,googleGrantId,googleVersion) VALUES(?,?,?,?,?,?,?,?)",
          )
            .bind(
              crypto.randomUUID(),
              now + 60_000,
              crypto.randomUUID(),
              now,
              now,
              userId,
              "missing-grant",
              1,
            )
            .run(),
        ).rejects.toThrow(/google_session_denied/);
      });
      write(r.events, "INSERT", "session", false);
      expect(r.auxDiff.sessionInsert).toBe(0);
      expect(r.sameSessions).toBe(true);
    },
    testTimeout,
  );

  test(
    "PC7 isolated storage control: account insertion and deletion",
    async () => {
      const r = await measure("PC7", async () => {
        const id = crypto.randomUUID();
        const now = Date.now();
        await env.AUTH_DB.prepare(
          "INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
        )
          .bind(id, id, "synthetic", userId, now, now)
          .run();
        await env.AUTH_DB.prepare("DELETE FROM account WHERE id=?").bind(id).run();
      });
      const added = write(r.events, "INSERT", "account");
      const removed = write(r.events, "DELETE", "account");
      expect(added.changes).toBe(1);
      expect(removed.changes).toBe(1);
      expect(added.seq).toBeLessThan(removed.seq);
      expect(r.auxDiff).toMatchObject({ accountInsert: 0, accountUpdate: 0, accountDelete: 0 });
    },
    testTimeout,
  );

  // PC8 も保存層の隔離計測対照。所有変更（account.userId の UPDATE）の捕捉を示す。
  test(
    "PC8 isolated storage control: account ownership change",
    async () => {
      // account.userId には user(id) への外部キーがあるため、移転先の user 行が要る。
      // 単一ユーザ前提の他試験へ影響させないよう、この試験の中だけで出し入れする。
      const when8 = new Date().toISOString();
      await h.authDb
        .prepare(
          'INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
        )
        .bind("pc8-owner-user", "PC8 Owner", "pc8-owner@example.invalid", 1, when8, when8)
        .run();
      try {
        const r = await measure("PC8", async () => {
          await env.AUTH_DB.prepare("UPDATE account SET userId=? WHERE id=?")
            .bind("pc8-owner-user", "pc8-account-row")
            .run();
        });
        const changed = write(r.events, "UPDATE", "account");
        expect(changed.changes).toBe(1);
        expect(r.auxDiff.accountUpdate).toBe(1);
      } finally {
        await h.authDb.prepare('DELETE FROM "user" WHERE id=?').bind("pc8-owner-user").run();
      }
    },
    testTimeout,
  );

  // PC9 は計測方式の隔離対照：保存層到達前の呼出し（session.create.before の中止）を、
  // フック計測点が同じ履歴へ呼出し事件と中止の決定を残すことで「呼出し自体がなかった」
  // 場合と識別できることを示す。候補の createAuth は使わない。
  // 候補取引への接続そのものの陽性対照は PC2（候補 createAuth の実呼出しの捕捉）。
  test(
    "PC9 isolated measurement control: session create call aborted before storage",
    async () => {
      const r = await measure("PC9", async () => {
        const standalone = betterAuth({
          database: env.AUTH_DB,
          baseURL: PUBLIC_ORIGIN,
          basePath: "/api/auth",
          trustedOrigins: [PUBLIC_ORIGIN],
          secret: env.BETTER_AUTH_SECRET,
          emailAndPassword: { enabled: true, disableSignUp: true },
          databaseHooks: {
            session: {
              create: {
                before: async () => {
                  log({ kind: "note", note: "session-create-call" });
                  return false;
                },
              },
            },
          },
          rateLimit: { enabled: false },
          telemetry: { enabled: false },
        });
        await standalone.handler(post("sign-in/email", { email: mail, password }));
      });
      const calls = r.events.filter((e) => e.kind === "note" && e.note === "session-create-call");
      expect(calls).toHaveLength(1);
      // ファクトリ差し替えの計測点でも、呼出し1件と中止の決定が独立に残る。
      expect(
        r.events.filter((e) => e.kind === "hook-call" && e.hook === "session-create"),
      ).toHaveLength(1);
      expect(
        r.events.find((e) => e.kind === "hook-decision" && e.hook === "session-create"),
      ).toMatchObject({ outcome: "abort" });
      expect(dbEvents(r.events, "INSERT", "session")).toHaveLength(0);
      expect(r.auxDiff.sessionInsert).toBe(0);
      expect(r.sameSessions).toBe(true);
    },
    testTimeout,
  );
});
