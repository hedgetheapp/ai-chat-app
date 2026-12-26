#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import { constants as F } from "node:fs";
import fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  ALLOWLIST_VERSION,
  APP_DATABASES,
  APP_MIGRATION_SQL,
  FORBIDDEN_TABLES,
  MIGRATIONS,
  TABLE_NAMES,
  TABLES,
} from "./backup-allowlist.mjs";

export const PAGE_SIZE = 500;
const DATA_LIMIT = 64 * 1024 * 1024;
const SQL_LIMIT = 80 * 1024;
const MARKER = ".incomplete";
const RESTORE_HOLD = ".restore-incomplete.json";
const TRUST_ROOT = "/etc/ai-chat-app/t29-restore";
const APPROVAL_KIND = "t29-prod-restore-v1";
const SAFETY_SQL = Object.freeze([
  `UPDATE "ai_jobs" SET "status" = 'manual_review' WHERE "status" = 'running';`,
  `UPDATE "ai_execution_sessions" SET "continuity_state" = 'dirty_uncommitted' WHERE "provider_session_id" IS NULL AND "continuity_state" = 'clean';`,
]);
const HEADER = "-- T-29 APP_DB logical backup v1\n";
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const GEN = /^backup-([0-9]{8}T[0-9]{9}Z)-([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;
const own = (o, k) => Object.hasOwn(o, k);
const q = (s) => '"' + s + '"'; // only identifiers drawn from frozen APP schema
const sha = (s) => createHash("sha256").update(s).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (xs) => [...xs].sort();
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const safeDigest = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const isAccountId = (s) => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const isDatabaseId = (s) =>
  typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
export const RESTORE_SCOPE_SHA256 = sha(
  json({
    operation: "replace-all-rows-allowlisted-app-only",
    allowlist: ALLOWLIST_VERSION,
    migrations: MIGRATIONS,
    ddl_sha256: APP_MIGRATION_SQL.map(sha),
    tables: TABLE_NAMES.map((name) => ({
      name,
      columns: TABLES[name].columns,
      nullified: TABLES[name].redact,
      content_excluded: TABLES[name].contentExcluded === true,
    })),
    safety_sql: SAFETY_SQL,
  }),
);
export const CONTENT_EXCLUDED_TABLES = Object.freeze(
  TABLE_NAMES.filter((t) => TABLES[t].contentExcluded),
);
export const CONTENT_TABLE_NAMES = Object.freeze(
  TABLE_NAMES.filter((t) => !TABLES[t].contentExcluded),
);
const FAILURE_RECORD = ".failure.json";
class BackupError extends Error {}
function requireThat(ok, message) {
  if (!ok) throw new BackupError(message);
}
function publicError(e) {
  return e instanceof BackupError
    ? e.message
    : "ローカル入出力、SQLite または不明エラー。値は表示しません";
}

export function resolveDatabase(env) {
  requireThat(
    typeof env === "string" && own(APP_DATABASES, env),
    "環境は staging または prod のみ",
  );
  return APP_DATABASES[env];
}

export function selectPage(table, offset) {
  requireThat(own(TABLES, table), "許可外テーブル");
  requireThat(
    Number.isSafeInteger(offset) && offset >= 0 && offset % PAGE_SIZE === 0,
    "ページ位置が不正",
  );
  const d = TABLES[table];
  const columns = d.columns.map((c) => (d.redact.includes(c) ? "NULL AS " + q(c) : q(c)));
  // Primary key first; frozen columns break nullable-key ties. Never sort on a hidden token.
  const order = [...new Set([...d.pk, ...d.columns])].filter((c) => !d.redact.includes(c)).map(q);
  return (
    "SELECT " +
    columns.join(", ") +
    " FROM " +
    q(table) +
    " ORDER BY " +
    order.join(", ") +
    " LIMIT " +
    PAGE_SIZE +
    " OFFSET " +
    offset +
    ";"
  );
}

const WRANGLER = ["-y", "wrangler@4.171.1"];
const RESTORE_BINDING = "T29_FIXED_APP_DB";

function checkFixedTarget(db, target) {
  requireThat(
    db === APP_DATABASES.prod &&
      target?.databaseName === db &&
      isAccountId(target.accountId) &&
      isDatabaseId(target.databaseId),
    "本番の固定接続先が不正",
  );
}

function matchDatabaseList(list, db, target) {
  requireThat(
    Array.isArray(list) &&
      list.every((row) => row && typeof row.name === "string") &&
      !list.some((row) => row.name.toUpperCase() === RESTORE_BINDING),
    "固定 Account の D1 一覧の形式または固定バインドを確認できません",
  );
  const matches = list.filter((row) => row.name === db);
  const found = matches[0];
  requireThat(
    matches.length === 1 &&
      found.uuid === target.databaseId &&
      (!own(found, "account_id") || found.account_id === target.accountId),
    "固定 Account の APP_DB 実 ID が本人承認／信頼設定と一致しません",
  );
}

function wranglerFailureMessage(err) {
  const code = err?.code;
  const signal = err?.signal;
  const safeCode =
    Number.isFinite(code) ||
    (typeof code === "string" && /^[A-Za-z0-9_.-]{1,32}$/u.exec(code)?.[0] === code);
  const safeSignal =
    typeof signal === "string" && /^[A-Z][A-Z0-9]{0,15}$/u.exec(signal)?.[0] === signal;
  return (
    "D1 実行結果を取得できません（子プロセス詳細は非表示）" +
    "：終了コード=" +
    (safeCode ? code : "不明") +
    "／シグナル=" +
    (safeSignal ? signal : "なし") +
    "／タイムアウト=" +
    (err?.killed === true ? "あり" : "なし")
  );
}

// Only child invocation failure is retryable. Never retain the error, stdout, or command.
export class WranglerInvokeError extends BackupError {
  constructor(err) {
    super(wranglerFailureMessage(err));
  }
}

// Inject only the child boundary: tests cover the same decode and error paths as production.
export function makeWranglerInvoker(runChild) {
  return async (args, options) => {
    let output;
    try {
      output = await runChild("npx", args, options);
    } catch (err) {
      throw new WranglerInvokeError(err);
    }
    try {
      return JSON.parse(output.stdout);
    } catch {
      // The child already succeeded. Discard the decoder diagnostic and never retry this failure.
      throw new BackupError(wranglerFailureMessage());
    }
  };
}
const runWrangler = makeWranglerInvoker(promisify(execFile));

const readRetryDelays = Object.freeze([1000, 3000]);
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Single-query retry is not a SQL authorization check. Only internal reads are sent here.
// PRAGMA has write forms: a prefix is not sufficient. Never repeat a second statement.
function repeatableSingleRead(sql) {
  const s = sql.trim();
  if (/^SELECT\b/i.test(s)) return !s.replace(/;$/, "").includes(";");
  if (!/^PRAGMA\b/i.test(s)) return false;
  return allowedBatchRead(s) || s === "PRAGMA foreign_key_check;";
}

async function executeWrangler(db, sql, target, beforeIssue, invoke, retryRead, sleep = sleepMs) {
  const call = async (args, options) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await invoke(args, options);
      } catch (err) {
        if (
          !retryRead ||
          beforeIssue ||
          !(err instanceof WranglerInvokeError) ||
          attempt >= readRetryDelays.length
        )
          throw err;
        await sleep(readRetryDelays[attempt]);
      }
    }
  };
  // Independent of user checkout files, binding aliases or the local working directory.
  // For a bound call Wrangler only sees the fixed Account and this exact database_id.
  const env = { WRANGLER_LOG: "log", WRANGLER_SEND_METRICS: "false" };
  for (const k of [
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TERM",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "TMPDIR",
  ]) {
    if (typeof process.env[k] === "string") env[k] = process.env[k];
  }
  const options = {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    shell: false,
    env,
  };
  // Untargeted APP reads and staging keep their existing route.
  if (!target) {
    const args = [...WRANGLER, "d1", "execute", db, "--remote", "--json", "--command", sql];
    beforeIssue?.();
    return call(args, options);
  }
  const cwd = await fs.mkdtemp(path.join(path.resolve(tmpdir()), "t29-bound-app-"));
  const config = path.join(cwd, "wrangler.t29.json");
  try {
    await fs.writeFile(
      config,
      json({
        name: "t29-bound-app",
        compatibility_date: "2024-01-01",
        account_id: target.accountId,
        d1_databases: [
          {
            binding: RESTORE_BINDING,
            database_name: db,
            database_id: target.databaseId,
          },
        ],
      }),
      { flag: "wx", mode: 0o600 },
    );
    env.CLOUDFLARE_ACCOUNT_ID = target.accountId;
    const scoped = { ...options, cwd };
    const withConfig = ["--config", config];
    const args = [
      ...WRANGLER,
      "d1",
      "execute",
      RESTORE_BINDING,
      "--remote",
      "--json",
      "--command",
      sql,
      ...withConfig,
    ];
    const list = await call([...WRANGLER, "d1", "list", "--json", ...withConfig], scoped);
    matchDatabaseList(list, db, target);
    // No await, filesystem operation or provider lookup after the start check.
    beforeIssue?.();
    return await call(args, scoped);
  } finally {
    // Only dispose of this invocation's generated, credential-free descriptor.
    await fs.unlink(config).catch(() => {});
    await fs.rmdir(cwd).catch(() => {});
  }
}

const DRIVE_ROOT = "1iGHQRmUASxKcTEFQMT_ZI6eXVKchjIi4";
const DRIVE_BIN = "/opt/hatch/bin/hatch_gws_cli";
const DRIVE_MIME = "application/vnd.google-apps.folder";
const fileId = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(s);
const copiedEnv = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "no_proxy",
  "NO_PROXY",
  "NODE_USE_ENV_PROXY",
];
async function runDrive(args, parseJson) {
  const env = {};
  for (const k of copiedEnv) if (typeof process.env[k] === "string") env[k] = process.env[k];
  const { stdout } = await promisify(execFile)(DRIVE_BIN, args, {
    env,
    encoding: "utf8",
    shell: false,
    maxBuffer: 1024 * 1024,
    timeout: 120000,
  });
  return parseJson ? JSON.parse(stdout) : undefined;
}
function exactKeys(o, keys, message) {
  requireThat(
    o && typeof o === "object" && !Array.isArray(o) && same(sorted(Object.keys(o)), sorted(keys)),
    message,
  );
}

function makeContext(deps) {
  const now = deps.now ?? (() => new Date());
  const mocked = Boolean(deps.execute || deps.invokeWrangler);
  requireThat(
    (!deps.trust && !deps.syncStart) || mocked,
    "本番接続と模擬の承認入力・開始同期は併用不可",
  );
  requireThat(
    !deps.resolveIdentity || (deps.execute && !deps.invokeWrangler),
    "簡易模擬の宛先証拠は実行模擬専用",
  );
  const root = deps.defaultStore ?? path.join(homedir(), "workspace/ai-chat-app/d1-backups");
  return {
    now,
    root,
    target: null,
    async drive(args, parseJson = true) {
      // Injected D1 tests never fall back to the real Drive binary.
      requireThat(!mocked || typeof deps.invokeDrive === "function", "Drive 模擬実行部が必要");
      try {
        return await (deps.invokeDrive ?? runDrive)(args, parseJson);
      } catch {
        throw new BackupError("Drive 応答を確認できません（子プロセス詳細は非表示）");
      }
    },
    mocked,
    testTrust: deps.trust ?? null,
    publish: deps.publishFile ?? publishFile,
    observeFile: deps.observeFile ?? lstatIf,
    transformRows: deps.transformRows ?? null,
    transformSql: deps.transformSql ?? null,
    transformManifestTables: deps.transformManifestTables ?? null,
    onStage: deps.onStage ?? null,
    syncStart: deps.syncStart ?? directorySync,
    syncTerminal: deps.syncTerminal ?? directorySync,
    queryBatch(env, sqls, beforeIssue) {
      return queryReadBatch(env, sqls, deps, env === "prod" ? this.target : null, beforeIssue);
    },
    async query(env, sql, beforeIssue) {
      const db = resolveDatabase(env);
      requireThat(Buffer.byteLength(sql) <= SQL_LIMIT, "SQL が単文の安全なサイズ上限を超過");
      const target = env === "prod" ? this.target : null;
      if (target) checkFixedTarget(db, target);
      requireThat(
        env !== "prod" || !/^\s*(DELETE|UPDATE|INSERT)\b/i.test(sql) || (target && beforeIssue),
        "照合済みの本人承認が無い本番書込みは禁止",
      );
      let response;
      try {
        if (deps.execute) {
          if (target) {
            requireThat(deps.resolveIdentity, "固定接続先の模擬証拠が必要");
            matchDatabaseList(await deps.resolveIdentity(db, target), db, target);
          }
          beforeIssue?.();
          response = await deps.execute(db, sql, target);
        } else {
          response = await executeWrangler(
            db,
            sql,
            target,
            beforeIssue,
            deps.invokeWrangler ?? runWrangler,
            !beforeIssue && repeatableSingleRead(sql),
            deps.sleep,
          );
        }
      } catch (e) {
        if (e instanceof BackupError) throw e;
        throw new BackupError("D1 の応答なし／結果不明（値・SQL 非表示）");
      }
      requireThat(
        Array.isArray(response) &&
          response.length === 1 &&
          response[0]?.success === true &&
          Array.isArray(response[0].results) &&
          !response[0].error,
        "D1 単文の正常応答を確認できません",
      );
      return response[0].results;
    },
  };
}

async function lstatIf(p) {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function privateDir(input, create = false) {
  requireThat(
    typeof input === "string" && input.trim() && !input.split(/[\\/]/).includes(".."),
    "許可できないパス",
  );
  const abs = path.resolve(input);
  const root = path.parse(abs).root;
  let p = root;
  for (const name of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    p = path.join(p, name);
    let t = await lstatIf(p);
    if (!t && create) {
      await fs.mkdir(p, { mode: 0o700 });
      t = await fs.lstat(p);
    }
    requireThat(t?.isDirectory() && !t.isSymbolicLink(), "ディレクトリ未確認またはリンク");
  }
  const t = await fs.lstat(abs);
  requireThat(
    (!process.getuid || t.uid === process.getuid()) && (t.mode & 0o077) === 0,
    "保管先は本人所有 0700 が必要",
  );
  return abs;
}

async function privateFile(p, limit) {
  const f = await fs.open(p, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const a = await f.stat();
    requireThat(
      a.isFile() &&
        a.nlink === 1 &&
        (!process.getuid || a.uid === process.getuid()) &&
        !(a.mode & 0o077) &&
        a.size <= limit,
      "バックアップファイル実体・権限・サイズが不正",
    );
    const b = await f.readFile();
    const z = await f.stat();
    const l = await fs.lstat(p);
    for (const y of [z, l])
      requireThat(
        a.dev === y.dev &&
          a.ino === y.ino &&
          a.size === y.size &&
          a.mtimeMs === y.mtimeMs &&
          a.ctimeMs === y.ctimeMs &&
          b.length === a.size,
        "読み取り中にファイルが変化",
      );
    return b;
  } finally {
    await f.close();
  }
}

async function directorySync(p) {
  const f = await fs.open(p, F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW);
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}

async function publishFile(p, b) {
  const f = await fs.open(p, "wx", 0o600);
  try {
    await f.writeFile(b);
    await f.sync();
  } finally {
    await f.close();
  }
}

async function exclusive(dir, fn) {
  const guard = path.join(dir, ".t29.lock");
  let handle;
  try {
    handle = await fs.open(guard, "wx", 0o600);
  } catch (e) {
    if (e.code === "EEXIST")
      throw new BackupError("同じ環境の操作が進行中、または前回中断のロックあり");
    throw e;
  }
  async function unlock() {
    try {
      await handle.close();
      await fs.unlink(guard);
      return true;
    } catch {
      return false;
    }
  }
  let result;
  try {
    result = await fn();
  } catch (error) {
    await unlock();
    throw error; // do not replace a remote-unknown classification
  }
  return (await unlock())
    ? result
    : {
        ...result,
        local_lock_cleanup_confirmed: false,
        must_keep_stopped: true,
      };
}

// No CLI switch or environment value can select the production trust root.
// Test injection is on the in-process API only, never reachable from CLI argv.
async function trustBytes(root, name, uid, limit, fixture) {
  const target = path.resolve(root, name);
  requireThat(path.dirname(target) === root, "承認ファイル名が不正");
  if (fixture) {
    await privateDir(root);
  } else {
    for (let p = root; ; p = path.dirname(p)) {
      const sd = await fs.lstat(p);
      requireThat(
        sd.isDirectory() && !sd.isSymbolicLink() && sd.uid === uid && (sd.mode & 0o022) === 0,
        "承認保護領域の所有・権限を確認できません",
      );
      if (path.dirname(p) === p) break;
    }
  }
  const f = await fs.open(target, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const st = await f.stat();
    requireThat(
      st.isFile() &&
        st.uid === uid &&
        (st.mode & 0o022) === 0 &&
        st.nlink === 1 &&
        st.size > 0 &&
        st.size <= limit,
      "承認ファイルの所有・権限が不正",
    );
    const b = await f.readFile();
    for (const current of [await f.stat(), await fs.lstat(target)]) {
      requireThat(
        st.ino === current.ino &&
          st.dev === current.dev &&
          st.size === current.size &&
          st.mtimeMs === current.mtimeMs &&
          st.ctimeMs === current.ctimeMs &&
          b.length === st.size,
        "承認ファイルの実体が変化",
      );
    }
    return b;
  } finally {
    await f.close();
  }
}

function parseCanonical(buf, label) {
  let item;
  try {
    item = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new BackupError(label + "を解釈できません");
  }
  requireThat(Buffer.from(json(item)).equals(buf), label + "の形が不正");
  return item;
}

async function prodAuthority(ctx) {
  const fixture = ctx.testTrust;
  requireThat(!ctx.mocked || fixture, "模擬実行には隔離した本人承認記録が必要");
  const root = fixture ? path.resolve(fixture.root) : TRUST_ROOT;
  const uid = fixture && process.getuid ? process.getuid() : 0;
  const trust = await trustBytes(root, "authority.json", uid, 8192, fixture);
  const config = parseCanonical(trust, "本番の固定接続・署名設定");
  exactKeys(
    config,
    ["version", "database_name", "database_id", "account_id", "public_key_pem"],
    "本番の固定接続設定が不正",
  );
  requireThat(
    config.version === 1 &&
      config.database_name === APP_DATABASES.prod &&
      isAccountId(config.account_id) &&
      isDatabaseId(config.database_id) &&
      typeof config.public_key_pem === "string",
    "本番の固定APP_DBを確認できません",
  );
  return { fixture, root, uid, trust, config };
}

async function prodApproval(ctx, ref, source) {
  try {
    const { fixture, root, uid, trust, config } = await prodAuthority(ctx);
    const raw = await trustBytes(root, ref + ".json", uid, 8192, fixture);
    const record = parseCanonical(raw, "承認記録");
    exactKeys(record, ["statement", "signature"], "承認記録の項目が不正");
    const st = record.statement;
    exactKeys(
      st,
      [
        "version",
        "operation",
        "ref",
        "env",
        "database_name",
        "database_id",
        "account_id",
        "data_sha256",
        "scope_sha256",
        "approved_at",
        "expires_at",
      ],
      "承認対象を確認できません",
    );
    const now = ctx.now().getTime();
    requireThat(
      st.version === 1 &&
        st.operation === APPROVAL_KIND &&
        st.ref === ref &&
        st.env === "prod" &&
        st.database_name === config.database_name &&
        st.database_id === config.database_id &&
        st.account_id === config.account_id &&
        st.data_sha256 === source.manifest.data_sha256 &&
        st.scope_sha256 === RESTORE_SCOPE_SHA256 &&
        isIso(st.approved_at) &&
        isIso(st.expires_at) &&
        Date.parse(st.approved_at) <= now &&
        now < Date.parse(st.expires_at),
      "承認の適用先・世代指紋・範囲・期限が不一致",
    );
    requireThat(
      typeof record.signature === "string" && /^[A-Za-z0-9_-]{86}$/.test(record.signature),
      "承認署名の形式が不正",
    );
    const sig = Buffer.from(record.signature, "base64url");
    requireThat(
      sig.length === 64 && sig.toString("base64url") === record.signature,
      "承認署名の正規形が不正",
    );
    const msg = Buffer.from(json(st));
    let valid;
    if (fixture?.verify) {
      valid = await fixture.verify(config.public_key_pem, msg, sig);
    } else {
      const key = createPublicKey(config.public_key_pem);
      requireThat(key.asymmetricKeyType === "ed25519", "本人承認の公開鍵形式が不正");
      valid = verifySignature(null, msg, key, sig);
    }
    requireThat(valid === true, "本人承認の署名が一致しません");
    return {
      ref,
      record_sha256: sha(raw),
      authority_sha256: sha(trust),
      approved_at: st.approved_at,
      expires_at: st.expires_at,
      databaseName: config.database_name,
      databaseId: config.database_id,
      accountId: config.account_id,
    };
  } catch (e) {
    if (e instanceof BackupError) throw e;
    throw new BackupError("保護された本人承認記録・対象DBを確認できないため復元しません");
  }
}

function stamp(iso) {
  return iso.replace(/[-:.]/g, "");
}
function isoNow(ctx) {
  return ctx.now().toISOString();
}
function isIso(s) {
  if (typeof s !== "string") return false;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) && d.toISOString() === s;
}

function counter(data) {
  if (data.length === 1) exactKeys(data[0], ["n"], "D1 の件数列が不正");
  requireThat(
    data.length === 1 && Number.isSafeInteger(data[0]?.n) && data[0].n >= 0,
    "D1 の件数を確認できません",
  );
  return data[0].n;
}

const HISTORY_SQL = 'SELECT "name" FROM "d1_migrations" ORDER BY "id";';
async function migrations(ctx, env) {
  return checkedMigrations(await ctx.query(env, HISTORY_SQL));
}
function checkedMigrations(rows) {
  const names = rows.map((r) => r.name);
  requireThat(
    same(sorted(names), sorted(MIGRATIONS)),
    "マイグレーションは固定 app 0001〜0008＋0011〜0022 と一致しません",
  );
  // Publish the pinned order, not the database's migration application order.
  return [...MIGRATIONS];
}

const SCHEMA_SQL =
  "SELECT name, type, tbl_name, sql FROM sqlite_schema WHERE type IN ('table', 'index', 'trigger', 'view');";
// Batch only the fixed reads the caller actually uses. A PRAGMA prefix alone
// does not imply read-only; neither a second statement nor a changed projection is valid.
const fixedBatchReads = new Set([
  HISTORY_SQL,
  SCHEMA_SQL,
  ...TABLE_NAMES.flatMap((t) => [
    "PRAGMA table_xinfo(" + q(t) + ");",
    "PRAGMA index_list(" + q(t) + ");",
    "PRAGMA foreign_key_list(" + q(t) + ");",
  ]),
  ...CONTENT_TABLE_NAMES.flatMap((t) => [
    "SELECT COUNT(*) AS n FROM " + q(t) + ";",
    selectPage(t, 0),
  ]),
]);
const safeIndexName = (s) =>
  typeof s === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.exec(s)?.[0] === s;
function allowedBatchRead(s) {
  if (typeof s !== "string" || !/^(?:SELECT|PRAGMA) /u.test(s)) return false;
  if (fixedBatchReads.has(s)) return true;
  const name = /^PRAGMA index_info\("([A-Za-z_][A-Za-z0-9_]*)"\);$/u.exec(s);
  return name !== null && name[0] === s;
}
function batchRows(response, count) {
  const error = "D1 束ねの正常応答を確認できません";
  requireThat(Array.isArray(response) && response.length === count, error);
  const rows = [];
  for (const item of response) {
    requireThat(
      item?.success === true && Array.isArray(item.results) && !own(item, "error"),
      error,
    );
    rows.push(item.results);
  }
  return rows;
}

// 正常時の全文列は同一。異常時は同じ束の固定読み取りに限り先行可、完全応答なしなら原因不明で拒否、次の束・書込み・公開は禁止
export async function queryReadBatch(env, sqls, deps = {}, target = null, beforeIssue) {
  const db = resolveDatabase(env);
  if (target) checkFixedTarget(db, target);
  requireThat(Array.isArray(sqls) && sqls.length > 0, "空または不正な読み取り束ね");
  const statements = Array.from(sqls);
  requireThat(statements.every(allowedBatchRead), "許可外の束ね読み取り文");
  const command = statements.join("\n");
  requireThat(Buffer.byteLength(command) <= SQL_LIMIT, "SQL 束ねが安全なサイズ上限を超過");
  try {
    if (deps.execute) {
      if (target) {
        requireThat(deps.resolveIdentity, "固定接続先の模擬証拠が必要");
        matchDatabaseList(await deps.resolveIdentity(db, target), db, target);
      }
      beforeIssue?.();
      const rows = [];
      for (const sql of statements) {
        rows.push(batchRows(await deps.execute(db, sql, target), 1)[0]);
      }
      return rows;
    }
    const response = await executeWrangler(
      db,
      command,
      target,
      beforeIssue,
      deps.invokeWrangler ?? runWrangler,
      !beforeIssue,
      deps.sleep,
    );
    return batchRows(response, statements.length);
  } catch (e) {
    if (e instanceof BackupError) throw e;
    throw new BackupError("D1 の応答なし／結果不明（値・SQL 非表示）");
  }
}

const SQLITE_META_TABLES = new Set(["d1_migrations", "sqlite_sequence", "_cf_KV"]);
let expectedSqlSchema;

function buildAppSchema(db) {
  db.exec("PRAGMA foreign_keys = ON;");
  for (const sql of APP_MIGRATION_SQL) db.exec(sql);
}

function ddlKey(row) {
  return JSON.stringify([row.type, row.name, row.tbl_name, row.sql]);
}

function projectDdl(rows, excludeMetadata, fixedTriggers) {
  const app = [];
  for (const row of rows) {
    exactKeys(row, ["name", "type", "tbl_name", "sql"], "DB の DDL 応答形式が不明");
    requireThat(
      typeof row.name === "string" &&
        typeof row.tbl_name === "string" &&
        !FORBIDDEN_TABLES.includes(row.name.toLowerCase()) &&
        !FORBIDDEN_TABLES.includes(row.tbl_name.toLowerCase()),
      "APP_DB のメタデータに禁止テーブル名",
    );
    const key = ddlKey(row);
    requireThat(
      ["table", "index"].includes(row.type) ||
        (row.type === "trigger" && fixedTriggers.includes(key)),
      "想定外のビュー／トリガー。境界を確認できません",
    );
    if (excludeMetadata && SQLITE_META_TABLES.has(row.tbl_name)) continue;
    requireThat(
      own(TABLES, row.tbl_name) &&
        (row.type === "table"
          ? row.tbl_name === row.name && typeof row.sql === "string"
          : row.sql === null || typeof row.sql === "string"),
      "許可外／実証不能なスキーマ実体",
    );
    app.push(key);
  }
  return sorted(app);
}

async function migrationDdl() {
  if (!expectedSqlSchema) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      buildAppSchema(db);
      const rows = db.prepare(SCHEMA_SQL).all();
      // Only the trusted, locally migrated SQLite schema supplies trigger SQL.
      // The v4 scope pins the three identities; no CREATE TRIGGER text is copied.
      const triggers = rows.filter((row) => row.type === "trigger");
      requireThat(
        same(sorted(triggers.map((row) => row.name)), [
          "lesson_proposer_live_insert",
          "lesson_proposer_normalize_insert",
          "lesson_proposer_normalize_update",
        ]) &&
          triggers.every(
            (row) => row.tbl_name === "memories_and_rules" && typeof row.sql === "string",
          ),
        "想定外のビュー／トリガー。境界を確認できません",
      );
      const fixedTriggers = Object.freeze(triggers.map(ddlKey));
      expectedSqlSchema = Object.freeze({
        fixedTriggers,
        ddl: Object.freeze(projectDdl(rows, true, fixedTriggers)),
      });
    } finally {
      db.close();
    }
  }
  return expectedSqlSchema;
}

// Compare the DDL visible at this read with the canonical migrated schema.
// A transient change absent from a probe's output and the surrounding reads
// is not excluded: matching observations do not prove interval stability.
async function assertSchemaIntact(rows, message) {
  const expected = await migrationDdl();
  const remote = projectDdl(rows, true, expected.fixedTriggers);
  requireThat(same(remote, expected.ddl), message);
}

const DDL_MISMATCH = "対象DBの固定APP DDLが不一致（生成列・CHECK・既定値・索引を含む）。削除なし";
const DDL_CHANGED =
  "対象DBの固定APP DDLが照合中に変化（生成列・CHECK・既定値・索引を含む）。削除なし";

export async function inspectSchema(ctx, env) {
  const [startHistory, startDdl] = await ctx.queryBatch(env, [HISTORY_SQL, SCHEMA_SQL]);
  const mig = checkedMigrations(startHistory);
  await assertSchemaIntact(startDdl, DDL_MISMATCH);
  let uniqueMismatch = null;
  for (const t of TABLE_NAMES) {
    const d = TABLES[t];
    const [cols, colsDdl, indexList, listDdl] = await ctx.queryBatch(env, [
      "PRAGMA table_xinfo(" + q(t) + ");",
      SCHEMA_SQL,
      "PRAGMA index_list(" + q(t) + ");",
      SCHEMA_SQL,
    ]);
    await assertSchemaIntact(colsDdl, DDL_CHANGED);
    const observed = cols.map((r) => [r.name, r.type, r.notnull, r.pk, r.hidden]);
    const expected = d.columns.map((c) => [
      c,
      d.types[c],
      d.notNull.includes(c) ? 1 : 0,
      d.pk.indexOf(c) + 1,
      0,
    ]);
    requireThat(same(observed, expected), "対象DBの許可列・型・主キーが相違: " + t);
    await assertSchemaIntact(listDdl, DDL_CHANGED);
    // Build only the valid prefix. Do not report a later malformed index before
    // checking the DDL observed after each preceding index.
    const indexes = [];
    const reads = [];
    let invalidIndex = false;
    for (const r of indexList) {
      if (r?.unique === 0) continue;
      const safeAuto =
        typeof r?.name === "string" &&
        r.name.startsWith("sqlite_autoindex_" + t + "_") &&
        /^\d+$/.test(r.name.slice(("sqlite_autoindex_" + t + "_").length));
      const declaredPartialUnique = r?.origin === "c" && r.partial === 1;
      if (
        r?.unique !== 1 ||
        !safeIndexName(r.name) ||
        !((r.partial === 0 && ["pk", "u"].includes(r.origin) && safeAuto) || declaredPartialUnique)
      ) {
        invalidIndex = true;
        break;
      }
      indexes.push(r);
      reads.push("PRAGMA index_info(" + q(r.name) + ");", SCHEMA_SQL);
    }
    if (!invalidIndex) reads.push("PRAGMA foreign_key_list(" + q(t) + ");", SCHEMA_SQL);
    const observations = reads.length ? await ctx.queryBatch(env, reads) : [];
    const keys = [];
    for (const [i, r] of indexes.entries()) {
      const declaredPartialUnique = r.origin === "c" && r.partial === 1;
      const ic = observations[2 * i];
      await assertSchemaIntact(observations[2 * i + 1], DDL_CHANGED);
      const cols = ic.sort((a, b) => a.seqno - b.seqno).map((x) => x.name);
      // Declared partial unique indexes are pinned by their canonical name as
      // well as their columns: a same-column index under another name is not
      // the canon index, whatever its WHERE clause says.
      keys.push(
        declaredPartialUnique
          ? JSON.stringify(["c", r.name, cols])
          : JSON.stringify([r.origin, cols]),
      );
    }
    requireThat(!invalidIndex, "未確認の一意制約: " + t);
    const expectedKeys = [
      ...d.unique.map((cols) => JSON.stringify(["u", cols])),
      ...d.partialUnique.map(([name, cols]) => JSON.stringify(["c", name, cols])),
      ...(d.pk.length ? [JSON.stringify(["pk", d.pk])] : []),
    ];
    // Keep the first mismatch, but report intervening DDL changes first.
    if (!same(sorted(keys), sorted(expectedKeys))) uniqueMismatch ??= t;
    const fks = observations.at(-2);
    await assertSchemaIntact(observations.at(-1), DDL_CHANGED);
    const shape = fks.map((r) => {
      requireThat(r.seq === 0 && r.on_update === "NO ACTION", "未確認の参照関係: " + t);
      return JSON.stringify([r.from, r.table, r.to, r.on_delete]);
    });
    requireThat(
      same(sorted(shape), sorted(d.foreign.map((f) => JSON.stringify(f)))),
      "対象DBの参照関係が相違: " + t,
    );
  }
  // Check the final DDL, then compare migration history at the two endpoints.
  // Neither check asserts that the schema was unchanged between observations.
  const [endDdl, endHistory] = await ctx.queryBatch(env, [SCHEMA_SQL, HISTORY_SQL]);
  await assertSchemaIntact(endDdl, DDL_CHANGED);
  const finalMig = checkedMigrations(endHistory);
  requireThat(same(finalMig, mig), "照合中のマイグレーション履歴が不一致");
  requireThat(uniqueMismatch === null, "対象DBの一意制約が相違: " + uniqueMismatch);
  return mig;
}

function cell(t, k, v) {
  const d = TABLES[t];
  const okText = typeof v === "string" && Buffer.from(v, "utf8").toString("utf8") === v;
  const okReal =
    typeof v === "number" &&
    Number.isFinite(v) &&
    (!Number.isInteger(v) || Number.isSafeInteger(v));
  const ok =
    v === null
      ? !d.notNull.includes(k)
      : d.types[k] === "TEXT"
        ? okText
        : d.types[k] === "INTEGER"
          ? Number.isSafeInteger(v)
          : okReal;
  requireThat(
    ok && (!d.redact.includes(k) || v === null),
    "値の型またはNULL化が不正: " + t + "." + k,
  );
  return v === 0 ? 0 : v;
}

function arrayRow(t, row) {
  const cols = TABLES[t].columns;
  exactKeys(row, cols, "取得列が一致しません: " + t);
  return cols.map((c) => cell(t, c, row[c]));
}

function literal(v) {
  if (v === null) return "NULL";
  if (typeof v === "number") return JSON.stringify(v);
  return "CAST(X'" + Buffer.from(v, "utf8").toString("hex") + "' AS TEXT)";
}
function insertPrefix(t) {
  return "INSERT INTO " + q(t) + " (" + TABLES[t].columns.map(q).join(", ") + ") VALUES ";
}
function valueTuple(row) {
  return "(" + row.map(literal).join(", ") + ")";
}
function fromLiteral(text) {
  if (text === "NULL") return null;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?$/.test(text)) {
    const n = Number(text);
    requireThat(Number.isFinite(n) && literal(n) === text, "数値の正規形でないSQL");
    return n;
  }
  const m = text.match(/^CAST\(X'((?:[0-9a-f]{2})*)' AS TEXT\)$/);
  requireThat(m, "INSERT値に許可されていないSQL");
  const decoded = Buffer.from(m[1], "hex").toString("utf8");
  requireThat(literal(decoded) === text, "テキストのバイト列を復元できません");
  return decoded;
}

function hashRows(rows, indices) {
  return sha(
    "[" +
      sorted(rows.map((r) => JSON.stringify(indices ? indices.map((i) => r[i]) : r))).join(",") +
      "]",
  );
}
function stats(t, rows) {
  const d = TABLES[t];
  const i = d.columns.map((_c, n) => n).filter((n) => !d.auditExclude.includes(d.columns[n]));
  const base = {
    name: t,
    columns: d.columns,
    nullified: d.redact,
    audit_excluded_columns: d.auditExclude,
    rows: rows.length,
    sha256: hashRows(rows),
    audit_sha256: hashRows(rows, i),
  };
  return d.contentExcluded ? { ...base, content_excluded: true } : base;
}

async function fetchRows(ctx, env) {
  const out = {};
  let budget = Buffer.byteLength(HEADER);
  for (const t of CONTENT_TABLE_NAMES) {
    const countSql = "SELECT COUNT(*) AS n FROM " + q(t) + ";";
    const [firstCount, firstPage] = await ctx.queryBatch(env, [countSql, selectPage(t, 0)]);
    const start = counter(firstCount);
    const rows = [];
    let offset = 0;
    let batch = firstPage;
    for (;;) {
      requireThat(batch.length <= PAGE_SIZE, "ページ上限超過: " + t);
      for (const row of batch) {
        const ar = arrayRow(t, row);
        budget += Buffer.byteLength(insertPrefix(t) + valueTuple(ar) + ";\n");
        requireThat(budget <= DATA_LIMIT, "抽出上限を超過（SQL 出力未確定）");
        rows.push(ar);
      }
      if (batch.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
      batch = await ctx.query(env, selectPage(t, offset));
    }
    const after = counter(await ctx.query(env, countSql));
    requireThat(start === after && after === rows.length, "取得中に件数が一致しません: " + t);
    out[t] = rows;
  }
  for (const t of CONTENT_EXCLUDED_TABLES) out[t] = [];
  return out;
}

// design.md section 4.3.4-1: pre-persistence rejection gate. The gate is
// the total pre-persistence decision for the artifact's non-disclosure
// conformance over the whole in-memory artifact (fetch result, assembled
// SQL, manifest entries): it validates the fetch result's regular form
// (fixed table set, one array per table, exact cell counts, scalar
// cells, redacted cells null, content-excluded tables empty), re-derives
// the assembled SQL and every manifest entry from the fetch result and
// requires exact equality, and returns a fixed per-condition
// identifier, or null when the artifact conforms. Anything whose
// conformance cannot be decided from these inputs yields
// "front-undecidable" and is rejected before persistence as well
// (fail-closed); no part of the decision is delegated to the
// post-persistence verifyBackup, which remains the separate section
// 4.3.2 condition over the published bytes. Pure: no I/O, no writes;
// the caller records the identifier. An observed contamination is
// reported with its own identifier even when another input's shape is
// undecidable.
function scalarCell(v) {
  if (v === null) return true;
  if (typeof v === "string") return Buffer.from(v, "utf8").toString("utf8") === v;
  return (
    typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))
  );
}

export function frontStageRejection(rows, sql, manifestTables) {
  let undecidable = false;
  const rowsOk = rows !== null && typeof rows === "object" && !Array.isArray(rows);
  if (!rowsOk || typeof sql !== "string" || sql.length === 0 || !Array.isArray(manifestTables))
    undecidable = true;

  // Fetch result: fixed table set and regular rows. A redacted cell
  // carrying a value, or any row of a content-excluded table, is fetched
  // content that must not reach the artifact (front-rows).
  let rowsRegular = rowsOk;
  if (rowsOk) {
    if (Object.keys(rows).length !== TABLE_NAMES.length || !TABLE_NAMES.every((t) => own(rows, t)))
      rowsRegular = false;
    for (const t of TABLE_NAMES) {
      const rr = rows[t];
      if (!Array.isArray(rr)) {
        rowsRegular = false;
        continue;
      }
      if (CONTENT_EXCLUDED_TABLES.includes(t) && rr.length > 0) return "front-rows";
      const width = TABLES[t].columns.length;
      const redactIdx = TABLES[t].redact.map((c) => TABLES[t].columns.indexOf(c));
      for (const row of rr) {
        if (!Array.isArray(row) || row.length !== width) {
          rowsRegular = false;
          continue;
        }
        for (const v of row) if (!scalarCell(v)) rowsRegular = false;
        for (const i of redactIdx) if (row[i] !== null) return "front-rows";
      }
    }
  }
  if (!rowsRegular) undecidable = true;

  // Assembled SQL: no INSERT for a content-excluded table, and the text
  // is exactly the deterministic assembly of the fetch result; any
  // other content is SQL-side non-conformance (front-sql).
  if (typeof sql === "string" && sql.length > 0) {
    for (const t of CONTENT_EXCLUDED_TABLES) if (sql.includes(insertPrefix(t))) return "front-sql";
    if (rowsRegular) {
      let expected = null;
      try {
        expected =
          HEADER +
          TABLE_NAMES.flatMap((t) =>
            rows[t].map((row) => insertPrefix(t) + valueTuple(row) + ";\n"),
          ).join("");
      } catch {
        expected = null;
      }
      if (expected === null) undecidable = true;
      else if (sql !== expected) return "front-sql";
    }
  }

  // Manifest entries: exactly one per table, each exactly the entry
  // derived from the fetch result. A value mismatch with the fixed key
  // set intact is manifest-side non-conformance (front-manifest); a
  // broken key set, a missing or duplicate entry, or an unknown entry
  // makes conformance undecidable.
  if (Array.isArray(manifestTables)) {
    const seen = new Set();
    for (const e of manifestTables) {
      if (
        e === null ||
        typeof e !== "object" ||
        typeof e.name !== "string" ||
        seen.has(e.name) ||
        !TABLE_NAMES.includes(e.name)
      )
        undecidable = true;
      else seen.add(e.name);
    }
    if (seen.size !== TABLE_NAMES.length) undecidable = true;
    if (rowsRegular) {
      for (const t of TABLE_NAMES) {
        const entry = manifestTables.find(
          (e) => e !== null && typeof e === "object" && e.name === t,
        );
        if (!entry) {
          undecidable = true;
          continue;
        }
        const want = stats(t, rows[t]);
        if (same(entry, want)) continue;
        const keys = Object.keys(want);
        const shapeOk =
          keys.every((k) => own(entry, k)) && Object.keys(entry).length === keys.length;
        if (shapeOk) return "front-manifest";
        undecidable = true;
      }
    }
  }
  return undecidable ? "front-undecidable" : null;
}

async function validateLocal(rows, plan = null, applied = null) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    // Always start from the authoritative migrated schema, never DDL
    // generated from the allowlist or obtained from an untrusted target.
    buildAppSchema(db);
    if (plan) {
      for (const sql of plan) db.exec(sql);
    } else {
      db.exec("BEGIN; PRAGMA defer_foreign_keys = ON;");
      for (const t of TABLE_NAMES) {
        const st = db.prepare(
          insertPrefix(t) + "(" + TABLES[t].columns.map(() => "?").join(", ") + ");",
        );
        for (const row of rows[t]) st.run(...row);
      }
      db.exec("COMMIT;");
    }
    requireThat(
      db.prepare("PRAGMA foreign_key_check;").all().length === 0,
      "参照整合の事前検証に失敗",
    );
    if (plan) {
      for (const t of TABLE_NAMES) {
        const r = db
          .prepare("SELECT " + TABLES[t].columns.map(q).join(", ") + " FROM " + q(t) + ";")
          .all()
          .map((r) => arrayRow(t, r));
        requireThat(
          hashRows(r) === hashRows((applied ?? rows)[t]),
          "復元SQLの事前照合に失敗: " + t,
        );
      }
    }
  } catch {
    throw new BackupError("固定APP DDLで一意制約／参照整合／復元SQLを検証できません");
  } finally {
    db.close();
  }
}

export async function verifyBackup(dir, internallyIncomplete = false) {
  const root = await privateDir(dir);
  requireThat(
    internallyIncomplete || !(await lstatIf(path.join(root, MARKER))),
    "抽出が未確定のバックアップ",
  );
  const mf = await privateFile(path.join(root, "manifest.json"), 2 * 1024 * 1024);
  const raw = mf.toString("utf8");
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    throw new BackupError("manifest JSON 不正");
  }
  requireThat(Buffer.from(json(m), "utf8").equals(mf), "manifest の正規形／キー重複不正");
  exactKeys(
    m,
    [
      "format",
      "env",
      "database_name",
      "extracted_at",
      "label",
      "schema_version",
      "allowlist_version",
      "data_bytes",
      "data_sha256",
      "tables",
    ],
    "manifest の項目が不正",
  );
  requireThat(
    m.format === 1 &&
      m.database_name === resolveDatabase(m.env) &&
      isIso(m.extracted_at) &&
      typeof m.label === "string" &&
      LABEL.test(m.label) &&
      m.allowlist_version === ALLOWLIST_VERSION &&
      same(m.schema_version, MIGRATIONS) &&
      safeDigest(m.data_sha256),
    "manifest の版・対象・時刻が不正",
  );
  const b = await privateFile(path.join(root, "data.sql"), DATA_LIMIT);
  requireThat(
    m.data_bytes === b.length && sha(b) === m.data_sha256,
    "data.sql 指紋またはバイト数不一致",
  );
  const body = b.toString("ascii");
  requireThat(
    Buffer.from(body, "ascii").equals(b) && body.startsWith(HEADER) && body.endsWith("\n"),
    "data.sql の正規形不正",
  );
  const rows = Object.fromEntries(TABLE_NAMES.map((t) => [t, []]));
  let last = 0;
  for (const line of body.slice(HEADER.length).split("\n").slice(0, -1)) {
    const mTable = line.match(/^INSERT INTO "([a-z_]+)" /);
    const t = mTable?.[1];
    requireThat(
      t && own(TABLES, t) && !FORBIDDEN_TABLES.includes(t),
      "許可外または禁止テーブル／SQL文",
    );
    const n = TABLE_NAMES.indexOf(t);
    requireThat(n >= last, "data.sql はテーブル順に並んでいません");
    last = n;
    const p = insertPrefix(t) + "(";
    requireThat(line.startsWith(p) && line.endsWith(");"), "固定許可列／INSERT形式が不一致: " + t);
    const pieces = line.slice(p.length, -2).split(", ");
    requireThat(pieces.length === TABLES[t].columns.length, "INSERT の値数が不一致: " + t);
    const ar = pieces.map((v, i) => cell(t, TABLES[t].columns[i], fromLiteral(v)));
    requireThat(line === insertPrefix(t) + valueTuple(ar) + ";", "INSERT の正規形が不一致: " + t);
    rows[t].push(ar);
  }
  requireThat(
    Array.isArray(m.tables) && m.tables.length === TABLE_NAMES.length,
    "manifest のテーブル集合不一致",
  );
  for (let i = 0; i < TABLE_NAMES.length; i++) {
    const t = TABLE_NAMES[i];
    if (TABLES[t].contentExcluded)
      requireThat(rows[t].length === 0, "内容除外テーブルの行が含まれています: " + t);
    const want = stats(t, rows[t]);
    const have = m.tables[i];
    exactKeys(have, Object.keys(want), "manifest のテーブル項目不正");
    requireThat(
      Object.keys(want).every((k) => same(have[k], want[k])),
      "件数・許可列・データ指紋が不一致: " + t,
    );
  }
  await validateLocal(rows);
  return { root, manifest: m, rows };
}

const originalMark = "T-29 extraction uncommitted\n";
async function updateMarker(root, state) {
  const tmp = path.join(root, ".t29-upload-tmp-" + randomUUID());
  await publishFile(tmp, json(state));
  try {
    await fs.rename(tmp, path.join(root, MARKER));
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  await directorySync(root);
}
async function driveList(ctx, query) {
  const res = await ctx.drive([
    "drive",
    "files",
    "list",
    "--params",
    JSON.stringify({
      q: query,
      fields: "nextPageToken,incompleteSearch,files(id,name,size)",
      pageSize: 100,
    }),
  ]);
  requireThat(
    Array.isArray(res?.files) && !res.nextPageToken && !res.incompleteSearch,
    "Drive 一覧が不完全です",
  );
  return res.files;
}

function readUploadState(marker, fingerprint, sizes) {
  if (marker === originalMark) return null;
  const invalid = "未完了マーカーが旧形式または不正です。再送せず手動照合が必要です";
  let state;
  try {
    state = JSON.parse(marker);
  } catch {
    throw new BackupError(invalid);
  }
  exactKeys(state, ["v", "manifest", "owner", "folder", "files"], invalid);
  requireThat(
    state.v === 2 &&
      json(state) === marker &&
      state.manifest === fingerprint &&
      typeof state.owner === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(state.owner) &&
      (state.folder === null || (fileId(state.folder) && state.folder !== DRIVE_ROOT)),
    invalid,
  );
  exactKeys(state.files, [...sizes.keys()], invalid);
  for (const [name, size] of sizes) {
    const entry = state.files[name];
    exactKeys(entry, ["status", "id", "size"], invalid);
    requireThat(
      entry.size === size &&
        (state.folder !== null || entry.status === "new") &&
        (entry.status === "confirmed"
          ? fileId(entry.id) && entry.id !== state.folder && entry.id !== DRIVE_ROOT
          : ["new", "pending"].includes(entry.status) && entry.id === null),
      invalid,
    );
  }
  return state;
}

async function findDriveGeneration(ctx, title) {
  const target = await ctx.drive([
    "drive",
    "files",
    "get",
    "--params",
    JSON.stringify({
      fileId: DRIVE_ROOT,
      fields: "id,name,mimeType,trashed",
    }),
  ]);
  requireThat(
    target?.id === DRIVE_ROOT && target.mimeType === DRIVE_MIME && target.trashed === false,
    "Drive 宛先フォルダの実在を確認できません",
  );
  const folders = await driveList(
    ctx,
    "'" +
      DRIVE_ROOT +
      "' in parents and trashed=false and name='" +
      title +
      "' and mimeType='" +
      DRIVE_MIME +
      "'",
  );
  requireThat(
    folders.length <= 1 &&
      folders.every((f) => f?.name === title && fileId(f.id) && f.id !== DRIVE_ROOT),
    "同一名のDrive世代を一意に照合できません",
  );
  return folders[0]?.id;
}

async function uploadVerified(ctx, input, stageHook = null) {
  const root = await privateDir(input),
    parent = path.dirname(root),
    mark = path.join(root, MARKER);
  requireThat(await lstatIf(mark), "完了済み世代は再アップロードしません");
  const marker = (await privateFile(mark, 4096)).toString("utf8");
  if (stageHook) stageHook("reverify");
  const v = await verifyBackup(root, true),
    m = v.manifest;
  const gen = "backup-" + stamp(m.extracted_at) + "-" + m.label;
  requireThat(
    path.basename(root) === gen && path.basename(parent) === m.env,
    "世代名・環境ディレクトリ・manifest が不一致",
  );
  if (stageHook) stageHook("upload");
  const title = m.env + "--" + gen,
    fingerprint = sha(json(m));
  const sizes = new Map([
    ["data.sql", m.data_bytes],
    ["manifest.json", Buffer.byteLength(json(m))],
  ]);
  const names = [...sizes.keys()];
  let state = readUploadState(marker, fingerprint, sizes);
  async function save(next) {
    await updateMarker(root, next);
    state = next;
  }

  async function reconcile() {
    const query = "'" + state.folder + "' in parents and trashed=false";
    const rows = await driveList(ctx, query);
    const seen = new Set(),
      ids = new Set([DRIVE_ROOT, state.folder]);
    const files = { ...state.files };
    for (const row of rows) {
      requireThat(
        fileId(row?.id) &&
          !ids.has(row.id) &&
          sizes.has(row.name) &&
          !seen.has(row.name) &&
          (typeof row.size === "string" || Number.isSafeInteger(row.size)) &&
          String(row.size) === String(sizes.get(row.name)),
        "Drive 世代内の名前／サイズ／IDが不明・重複・不一致です",
      );
      const entry = files[row.name];
      requireThat(
        entry.status !== "new" && (entry.id === null || entry.id === row.id),
        "Drive 世代内に未送信のファイルまたは別IDがあります",
      );
      files[row.name] = { ...entry, status: "confirmed", id: row.id };
      seen.add(row.name);
      ids.add(row.id);
    }
    if (!same(files, state.files)) await save({ ...state, files });
    requireThat(
      names.every((n) => files[n].status === "new" || seen.has(n)),
      "送信済みのDriveファイルを確認できません",
    );
    return seen.size;
  }

  try {
    let id = await findDriveGeneration(ctx, title);
    if (!state) {
      requireThat(!id, "同名の既存Drive世代を自分の世代と確認できません");
      // Only originalMark permits create. In v2 a null folder means create is pending.
      const files = Object.fromEntries(
        names.map((n) => [n, { status: "new", id: null, size: sizes.get(n) }]),
      );
      await save({ v: 2, manifest: fingerprint, owner: randomUUID(), folder: null, files });
      const made = await ctx.drive([
        "drive",
        "files",
        "create",
        "--params",
        JSON.stringify({ ignoreDefaultVisibility: true }),
        "--json",
        JSON.stringify({
          name: title,
          mimeType: DRIVE_MIME,
          parents: [DRIVE_ROOT],
          description: state.owner,
        }),
      ]);
      requireThat(
        fileId(made?.id) && made.id !== DRIVE_ROOT && !made.error,
        "作成先のDrive世代ID不明",
      );
      id = made.id;
      await save({ ...state, folder: id });
    }
    requireThat(
      id && (state.folder === null || state.folder === id),
      "記録済みのDrive世代が不明または別IDです",
    );
    const folder = await ctx.drive([
      "drive",
      "files",
      "get",
      "--params",
      JSON.stringify({
        fileId: id,
        fields: "id,name,mimeType,trashed,parents,description",
      }),
    ]);
    requireThat(
      folder?.id === id &&
        folder.name === title &&
        folder.mimeType === DRIVE_MIME &&
        folder.trashed === false &&
        same(folder.parents, [DRIVE_ROOT]) &&
        folder.description === state.owner,
      "Drive 世代の親・世代名・所有識別子を確認できません",
    );
    if (state.folder === null) await save({ ...state, folder: id });

    await reconcile();
    for (const n of names) {
      const entry = state.files[n];
      if (entry.status !== "new") continue;
      await save({ ...state, files: { ...state.files, [n]: { ...entry, status: "pending" } } });
      await ctx.drive(["drive", "+upload", path.join(root, n), "--parent", id, "--name", n], false);
    }
    requireThat((await reconcile()) === names.length, "Drive 世代一式の確認が未完了です");
  } catch (e) {
    if (state && (state.folder === null || names.some((n) => state.files[n].status === "pending")))
      throw new BackupError(
        publicError(e) + "。応答不明または未確認の送信が残るため再送しません。手動照合が必要です",
      );
    throw e;
  }
  // Child success alone does not commit; the authoritative listing and both local byte sizes must match.
  await directorySync(root);
  await fs.unlink(mark);
  try {
    await directorySync(root);
    await directorySync(parent);
  } catch {
    throw new BackupError("Drive 一式確認済み／ローカル完了印の同期未確認。実物照合後に判断");
  }
  return { backup: root, manifest: m, drive_folder_id: state.folder, storage_status: "保存完了" };
}

// design.md section 4.3.4-2 (reading confirmed 2026-12-26, broad scope):
// when extraction fails during artifact publication or at any later stage
// (pre-upload verification, re-verification inside uploadVerified, or the
// Drive stage), the generation's artifact files are removed; the
// non-retention obligation is not limited by stage. For failures from the
// front-stage check onward, a content-free failure record (stage, reason,
// marker state, and the settlement outcome) is left; earlier stages keep
// the v6 form (marker plus the thrown error only). Settlement is never
// swallowed: each artifact's removal is confirmed by observation, and an
// unconfirmed removal or an unwritable failure record is reported back to
// the caller so the thrown error can distinguish it from a plain failure.
// Settlement isolates each artifact: an unlink or observation failure for
// one file marks only that file unconfirmed and never stops the remaining
// file's disposal or the failure record. "removed" is claimed only when
// every artifact's absence was actually observed; an item whose state
// could not be observed is never treated as absent.
const SETTLE_DELETE_STAGES = new Set(["publish", "verify", "reverify", "upload"]);
async function settleExtractFailure(dest, stage, frontRejection, e, observe = lstatIf) {
  let settlement = null;
  if (SETTLE_DELETE_STAGES.has(stage)) {
    settlement = "removed";
    for (const name of ["data.sql", "manifest.json"]) {
      const target = path.join(dest, name);
      let confirmed = false;
      try {
        try {
          await fs.unlink(target);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        confirmed = !(await observe(target));
      } catch {
        confirmed = false;
      }
      if (!confirmed) settlement = "unconfirmed";
    }
  }
  if (stage === "discovery" || stage === "schema" || stage === "scan")
    return { settlement, recordWritten: false };
  let markerState = "unconfirmed";
  try {
    markerState = (await observe(path.join(dest, MARKER))) ? "present" : "absent";
  } catch {
    markerState = "unconfirmed";
  }
  const record = {
    stage,
    reason: frontRejection ?? publicError(e),
    marker: markerState,
  };
  if (settlement !== null) record.settlement = settlement;
  let recordWritten = true;
  try {
    await publishFile(path.join(dest, FAILURE_RECORD), json(record));
  } catch {
    recordWritten = false;
  }
  return { settlement, recordWritten };
}

async function extract(ctx, env, dir, label) {
  requireThat(LABEL.test(label), "label は英数字・_・- の1〜64文字");
  requireThat(
    !(await lstatIf(path.join(dir, RESTORE_HOLD))),
    "前回の復元が未確定。手順で照合するまで操作禁止",
  );
  const at = isoNow(ctx);
  const name = "backup-" + stamp(at) + "-" + label;
  const dest = path.join(dir, name);
  let stage = "discovery";
  let made = false;
  let frontRejection = null;
  try {
    await fs.mkdir(dest, { mode: 0o700 });
    made = true;
    await publishFile(path.join(dest, MARKER), "T-29 extraction uncommitted\n");
    stage = "schema";
    const mig = await inspectSchema(ctx, env);
    stage = "scan";
    const fetched = await fetchRows(ctx, env);
    const r = ctx.transformRows ? ctx.transformRows(fetched) : fetched;
    requireThat(same(await migrations(ctx, env), mig), "取得中のスキーマ変更を検知");
    const assembled =
      HEADER +
      TABLE_NAMES.flatMap((t) => r[t].map((row) => insertPrefix(t) + valueTuple(row) + ";\n")).join(
        "",
      );
    const sql = ctx.transformSql ? ctx.transformSql(assembled) : assembled;
    const b = Buffer.from(sql, "ascii");
    const statsTables = TABLE_NAMES.map((t) => stats(t, r[t]));
    const manifest = {
      format: 1,
      env,
      database_name: resolveDatabase(env),
      extracted_at: at,
      label,
      schema_version: mig,
      allowlist_version: ALLOWLIST_VERSION,
      data_bytes: b.length,
      data_sha256: sha(b),
      tables: ctx.transformManifestTables ? ctx.transformManifestTables(statsTables) : statsTables,
    };
    stage = "front-check";
    frontRejection = frontStageRejection(r, sql, manifest.tables);
    requireThat(!frontRejection, "保存境界の前段拒否: " + frontRejection);
    stage = "publish";
    await ctx.publish(path.join(dest, "data.sql"), b);
    await ctx.publish(path.join(dest, "manifest.json"), json(manifest));
    stage = "verify";
    await verifyBackup(dest, true);
    stage = "reverify";
    return await uploadVerified(ctx, dest, (s) => {
      stage = s;
      if (ctx.onStage) ctx.onStage(s);
    });
  } catch (e) {
    let settleUnconfirmed = false;
    if (made) {
      try {
        const s = await settleExtractFailure(dest, stage, frontRejection, e, ctx.observeFile);
        settleUnconfirmed =
          s.settlement === "unconfirmed" ||
          (!s.recordWritten && stage !== "discovery" && stage !== "schema" && stage !== "scan");
      } catch {
        settleUnconfirmed = true;
      }
    }
    throw new BackupError(
      "extract " +
        stage +
        " 失敗・未完了／完了未確認" +
        (settleUnconfirmed ? "・後始末確認不能" : "") +
        (made ? "（新規世代 " + name + "）" : "（既存への上書きなし）") +
        ": " +
        publicError(e),
    );
  }
}

// A self-reference column bound by a CHECK constraint (memories_and_rules.replaced_by_id:
// status='superseded' requires it NOT NULL) cannot use the null-then-relink deferral.
// Rows are inserted in dependency order of those declared columns with values intact;
// the remaining self references (e.g. revised_from_id, which points back at the
// superseded row) still go through null-then-relink, so the mutual reference pair a
// lesson revision creates does not form a cycle here.
function dependencyOrder(t, d, tableRows, self) {
  requireThat(d.pk.length === 1, "依存順の対象は単一列PKのみ: " + t);
  requireThat(
    self.every(([, , to]) => to === d.pk[0]),
    "自己参照の参照先がPKではありません: " + t,
  );
  const pkAt = d.columns.indexOf(d.pk[0]);
  const at = new Map(tableRows.map((row, i) => [JSON.stringify(row[pkAt]), i]));
  const deps = tableRows.map((row) => {
    const out = new Set();
    for (const [column] of self) {
      const v = row[d.columns.indexOf(column)];
      if (v === null) continue;
      const j = at.get(JSON.stringify(v));
      requireThat(j !== undefined, "自己参照の対象行がバックアップ内にありません: " + t);
      out.add(j);
    }
    return out;
  });
  const done = new Array(tableRows.length).fill(false);
  const order = [];
  while (order.length < tableRows.length) {
    let progressed = false;
    for (let i = 0; i < tableRows.length; i++) {
      if (done[i] || ![...deps[i]].every((j) => done[j])) continue;
      done[i] = true;
      order.push(tableRows[i]);
      progressed = true;
    }
    requireThat(progressed, "自己参照に循環があり復元順序を決められません: " + t);
  }
  return order;
}

export function planRestore(rows) {
  const fill = [];
  const relink = [];
  for (const t of TABLE_NAMES) {
    const d = TABLES[t];
    const self = d.foreign.filter(([, n]) => n === t);
    const intactSelf = self.filter(([column]) => d.orderedSelfRefs.includes(column));
    requireThat(
      intactSelf.length === d.orderedSelfRefs.length,
      "依存順の対象列が自己参照ではありません: " + t,
    );
    const deferredSelf = self.filter(([column]) => !d.orderedSelfRefs.includes(column));
    const ordered = intactSelf.length ? dependencyOrder(t, d, rows[t], intactSelf) : rows[t];
    let line = insertPrefix(t);
    let count = 0;
    for (const original of ordered) {
      const copy = [...original];
      const sets = [];
      for (const [column] of deferredSelf) {
        const i = d.columns.indexOf(column);
        if (original[i] !== null) {
          requireThat(!d.notNull.includes(column), "自己参照を保留できません: " + t);
          sets.push(q(column) + " = " + literal(original[i]));
          copy[i] = null;
        }
      }
      if (sets.length) {
        const pk = d.pk.map((k) => [k, original[d.columns.indexOf(k)]]);
        requireThat(
          pk.length && pk.every(([, v]) => v !== null),
          "自己参照の更新対象を一意に指定できません: " + t,
        );
        relink.push(
          "UPDATE " +
            q(t) +
            " SET " +
            sets.join(", ") +
            " WHERE " +
            pk.map(([k, v]) => q(k) + " = " + literal(v)).join(" AND ") +
            ";",
        );
      }
      const next = valueTuple(copy);
      if (count && Buffer.byteLength(line + ", " + next + ";") > SQL_LIMIT) {
        fill.push(line + ";");
        line = insertPrefix(t);
        count = 0;
      }
      line += (count ? ", " : "") + next;
      count++;
    }
    if (count) fill.push(line + ";");
  }
  const plan = [...fill, ...relink];
  requireThat(
    plan.every((s) => Buffer.byteLength(s) <= SQL_LIMIT),
    "1行が安全な復元SQLの上限を超過。削除はまだ行いません",
  );
  return plan;
}

function safetyRows(rows) {
  const a = Object.fromEntries(TABLE_NAMES.map((t) => [t, rows[t].map((r) => [...r])]));
  const job = TABLES.ai_jobs.columns.indexOf("status"),
    session = TABLES.ai_execution_sessions.columns.indexOf("continuity_state");
  const pid = TABLES.ai_execution_sessions.columns.indexOf("provider_session_id");
  let jobs = 0,
    sessions = 0;
  for (const r of a.ai_jobs)
    if (r[job] === "running") {
      r[job] = "manual_review";
      jobs++;
    }
  for (const r of a.ai_execution_sessions)
    if (r[pid] === null && r[session] === "clean") {
      r[session] = "dirty_uncommitted";
      sessions++;
    }
  return { rows: a, jobs, sessions };
}

async function audit(ctx, env, source, mode) {
  requireThat(source.manifest.env === env, "異なる環境のバックアップは照合しません");
  const full = mode === "post-restore";
  const expected = full ? safetyRows(source.rows) : null;
  const mig = await inspectSchema(ctx, env);
  requireThat(same(mig, source.manifest.schema_version), "監査先の移行版が不一致");
  const live = await fetchRows(ctx, env);
  const tables = TABLE_NAMES.map((t, i) => {
    const have = stats(t, live[t]),
      want = source.manifest.tables[i];
    return {
      name: t,
      expected_rows: want.rows,
      rows: have.rows,
      expected_sha256: want.audit_sha256,
      sha256: have.audit_sha256,
      excluded: want.audit_excluded_columns,
      match: have.rows === want.rows && have.audit_sha256 === want.audit_sha256,
      ...(expected ? { safety_match: have.sha256 === hashRows(expected.rows[t]) } : {}),
    };
  });
  const refOk = (await ctx.query(env, "PRAGMA foreign_key_check;")).length === 0;
  let identifierCounts = null;
  if (full) {
    identifierCounts = {
      nonnull_job_leases: counter(
        await ctx.query(
          env,
          'SELECT COUNT(*) AS n FROM "ai_jobs" WHERE "lease_token" IS NOT NULL;',
        ),
      ),
      nonnull_provider_sessions: counter(
        await ctx.query(
          env,
          'SELECT COUNT(*) AS n FROM "ai_execution_sessions" WHERE "provider_session_id" IS NOT NULL;',
        ),
      ),
    };
  }
  requireThat(same(await inspectSchema(ctx, env), mig), "監査中に固定APP DDLが変化");
  const idsAbsent = full ? Object.values(identifierCounts).every((n) => n === 0) : null;
  const contentMatch = refOk && tables.every((t) => t.match);
  const safetyVerified = full
    ? contentMatch && tables.every((t) => t.safety_match === true) && idsAbsent
    : null;
  return {
    mode,
    env,
    tables,
    foreign_keys_ok: refOk,
    content_match: contentMatch,
    identifier_counts: identifierCounts,
    old_identifiers_absent: idsAbsent,
    restore_safety: full ? (safetyVerified ? "verified" : "not-verified") : "not-checked",
    release_evidence: safetyVerified === true,
    resume_authorized: false,
    ...(expected
      ? {
          expected_transitions: {
            manual_review: expected.jobs,
            dirty_uncommitted: expected.sessions,
          },
        }
      : {}),
    verdict: full
      ? "復元後の安全化と完全一致の技術照合。解除は本人の別承認"
      : "内容比較専用。安全化・旧識別子・解除条件は未確認",
    ok: full ? safetyVerified === true : contentMatch,
  };
}

async function prepareGeneration(source, env) {
  requireThat(
    source.manifest.env === env && source.manifest.database_name === resolveDatabase(env),
    "バックアップ環境・APP_DB と復元先が不一致",
  );
  const plan = planRestore(source.rows);
  const expected = safetyRows(source.rows);
  await validateLocal(source.rows, [...plan, ...SAFETY_SQL], expected.rows);
  return { plan, expected };
}

async function confirmPreservation(dir, env, source) {
  try {
    const safe = await verifyBackup(dir);
    requireThat(safe.root !== source.root, "投入元とは別の保全世代が必要");
    await prepareGeneration(safe, env);
    for (const n of ["data.sql", "manifest.json"]) {
      const f = await fs.open(path.join(safe.root, n), F.O_RDONLY | F.O_NOFOLLOW);
      try {
        await f.sync();
      } finally {
        await f.close();
      }
    }
    await directorySync(safe.root);
    await directorySync(path.dirname(safe.root));
    const current = await verifyBackup(safe.root);
    requireThat(same(current.manifest, safe.manifest), "保全世代が検証中に変化");
    return current;
  } catch (e) {
    throw new BackupError(
      "直前保全を同環境・同復元方式で使えると確認できません。削除なし: " + publicError(e),
    );
  }
}

function approvalTrace(a) {
  return a
    ? {
        ref: a.ref,
        record_sha256: a.record_sha256,
        authority_sha256: a.authority_sha256,
        approved_at: a.approved_at,
        expires_at: a.expires_at,
        database_id: a.databaseId,
        account_id: a.accountId,
        scope_sha256: RESTORE_SCOPE_SHA256,
      }
    : null;
}

async function restore(ctx, env, source, dir, options) {
  const stop = path.join(dir, RESTORE_HOLD);
  requireThat(!(await lstatIf(stop)), "過去の復元が未確定。停止状態を維持し、別途照合してください");
  const { plan, expected } = await prepareGeneration(source, env);
  if (options.approval) {
    const used = path.join(dir, ".restore-approval-" + sha(options.approval.ref) + ".json");
    requireThat(!(await lstatIf(used)), "この本番承認参照は既に使用済み");
  }
  const target = await inspectSchema(ctx, env);
  requireThat(same(target, source.manifest.schema_version), "復元先の移行版が不一致");
  requireThat(
    (await ctx.query(env, "PRAGMA foreign_key_check;")).length === 0,
    "作業前の参照整合を確認できません",
  );
  const candidate = options.skip
    ? options.preBackup
    : (await extract(ctx, env, dir, options.preLabel ?? "pre-restore")).backup;
  const saved = await confirmPreservation(candidate, env, source);
  requireThat(same(await inspectSchema(ctx, env), target), "直前の対象スキーマが変化");
  if (options.approval) {
    const recheck = await prodApproval(ctx, options.approval.ref, source);
    requireThat(same(recheck, options.approval), "本人承認または固定接続先が消失・変更");
  }
  const attempt = randomUUID();
  const trace = {
    version: 2,
    attempt,
    env,
    database_name: resolveDatabase(env),
    scope_sha256: RESTORE_SCOPE_SHA256,
    source_generation: path.basename(source.root),
    source_sha256: source.manifest.data_sha256,
    pre_backup: saved.root,
    pre_backup_sha256: saved.manifest.data_sha256,
    phase: "write-may-start",
    skip_pre_backup: options.skip,
    skip_reason: options.reason ?? null,
    approval: approvalTrace(options.approval),
    started_at: isoNow(ctx),
  };
  await publishFile(stop, json(trace));
  if (options.approval) {
    await publishFile(
      path.join(dir, ".restore-approval-" + sha(options.approval.ref) + ".json"),
      json({ attempt, approval: trace.approval, source_sha256: trace.source_sha256 }),
    );
  }
  await ctx.syncStart(dir);
  requireThat(
    (await privateFile(stop, 16384)).equals(Buffer.from(json(trace))),
    "復元開始票の耐久・読み戻しを確認できません",
  );
  let stage = "delete";
  let submitted = 0;
  async function write(sql) {
    return ctx.query(env, sql, () => {
      if (submitted === 0 && options.approval) {
        requireThat(
          ctx.now().getTime() < Date.parse(options.approval.expires_at),
          "開始票を確定した後、初回破壊文の発行直前に本人承認が失効。破壊書込みなし",
        );
      }
      submitted++;
    });
  }
  let a;
  try {
    for (const t of [...TABLE_NAMES].reverse()) await write("DELETE FROM " + q(t) + ";");
    stage = "insert/relink";
    for (const sql of plan) await write(sql);
    stage = "safety";
    for (const sql of SAFETY_SQL) await write(sql);
    stage = "audit";
    a = await audit(ctx, env, source, "post-restore");
    if (!a.ok)
      return {
        ok: false,
        stage,
        submitted,
        must_keep_stopped: true,
        pre_backup: saved.root,
        audit: a,
      };
  } catch (e) {
    throw new BackupError(
      "復元未完了／反映範囲不明: " +
        stage +
        "、発行を試みた文数 " +
        submitted +
        "（適用済み件数ではありません）。通常書込みを止めたまま保全世代と対象を照合し、自動再実行しない: " +
        publicError(e),
    );
  }

  // The immutable terminal is separate from the guard. A failed local
  // finalization never removes or moves the guard, even if a file is visible.
  const terminalPath = path.join(dir, ".restore-terminal-" + attempt + ".json");
  const terminal = Buffer.from(
    json({
      version: 1,
      attempt,
      env,
      database_name: trace.database_name,
      phase: "remote-audited",
      start_record_sha256: sha(json(trace)),
      source_sha256: trace.source_sha256,
      pre_backup_sha256: trace.pre_backup_sha256,
      audit_sha256: sha(json(a)),
      submitted,
      remote_audit_ok: true,
      recorded_at: isoNow(ctx),
    }),
  );
  try {
    await publishFile(terminalPath, terminal);
    await ctx.syncTerminal(dir);
    requireThat(
      (await privateFile(terminalPath, 16384)).equals(terminal),
      "ローカル終端の読戻し不一致",
    );
  } catch {
    return {
      ok: false,
      stage: "local-terminal-unconfirmed",
      remote_audit_ok: true,
      local_terminal_saved: false,
      must_keep_stopped: true,
      resume_authorized: false,
      submitted,
      pre_backup: saved.root,
      audit: a,
    };
  }

  // After the terminal has been durably verified, archive the start guard
  // without unlinking it. If housekeeping fails, the durable terminal is
  // still authoritative and the guard survives under one of the two names.
  const archive = path.join(dir, ".restore-start-" + attempt + ".json");
  let archiveConfirmed = false;
  try {
    requireThat(!(await lstatIf(archive)), "既存の開始票は上書きしません");
    await fs.rename(stop, archive);
    await directorySync(dir);
    archiveConfirmed = (await privateFile(archive, 16384)).equals(Buffer.from(json(trace)));
  } catch {
    // Do not recategorize an already durable technical audit as remote unknown.
  }
  return {
    ok: true,
    env,
    submitted,
    pre_backup: saved.root,
    pre_backup_sha256: saved.manifest.data_sha256,
    safety: { manual_review: expected.jobs, dirty_uncommitted: expected.sessions },
    audit: a,
    remote_audit_ok: true,
    local_terminal_saved: true,
    archive_confirmed: archiveConfirmed,
    must_keep_stopped: true,
    resume_authorized: false,
  };
}

export function olderThan(iso, now, days) {
  requireThat(
    isIso(iso) &&
      now instanceof Date &&
      Number.isFinite(now.valueOf()) &&
      Number.isSafeInteger(days) &&
      days >= 1 &&
      days <= 36500,
    "保持日の設定が不正",
  );
  return now.getTime() - Date.parse(iso) > days * 86400000;
}
async function prune(ctx, env, dir, days, apply) {
  requireThat(!(await lstatIf(path.join(dir, RESTORE_HOLD))), "復元未確定中は世代整理しません");
  const list = [];
  const ignored = [];
  const now = ctx.now();
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const match = e.name.match(GEN);
    if (!match) continue; // own lock, prior tombs, etc.
    try {
      requireThat(e.isDirectory() && !e.isSymbolicLink(), "候補の実体不正");
      const p = path.join(dir, e.name);
      requireThat(
        same(sorted(await fs.readdir(p)), ["data.sql", "manifest.json"]),
        "構成の不明な世代は保持",
      );
      const v = await verifyBackup(p);
      const m = v.manifest;
      requireThat(
        m.env === env && stamp(m.extracted_at) === match[1] && m.label === match[2],
        "保管先の環境または世代名が不一致",
      );
      if (olderThan(m.extracted_at, now, days)) list.push(e.name);
    } catch {
      ignored.push(e.name);
    }
  }
  const deleted = [];
  if (apply) {
    for (const name of sorted(list)) {
      const p = path.join(dir, name),
        tomb = path.join(dir, ".prune-" + randomUUID());
      await fs.rename(p, tomb); // same directory; only two owned files are ever unlinked
      await fs.unlink(path.join(tomb, "data.sql"));
      await fs.unlink(path.join(tomb, "manifest.json"));
      await fs.rmdir(tomb);
      await directorySync(dir);
      deleted.push(name);
    }
  }
  return {
    ok: true,
    env,
    keep_days: days,
    dry_run: !apply,
    candidates: sorted(list),
    deleted,
    ignored: sorted(ignored),
  };
}

const flags = Object.freeze({
  extract: { env: 1, label: 1, store: 1 },
  upload: { backup: 1 },
  verify: { backup: 1 },
  restore: {
    backup: 1,
    env: 1,
    "pre-backup-label": 1,
    "pre-backup": 1,
    "approval-ref": 1,
    "skip-pre-backup": 0,
    reason: 1,
  },
  audit: { backup: 1, env: 1, mode: 1 },
  prune: { env: 1, "keep-days": 1, "dry-run": 0, execute: 0 },
});
function parse(argv) {
  const [op, ...args] = argv;
  requireThat(
    typeof op === "string" && own(flags, op),
    "使用法: d1-backup.mjs extract | upload | verify | restore | audit | prune",
  );
  const a = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    requireThat(/^--[a-z-]+$/.test(args[i]), "オプションの形式が不正");
    const k = args[i].slice(2);
    requireThat(own(flags[op], k) && !own(a, k), "未知または重複オプション");
    if (flags[op][k]) {
      const v = args[++i];
      requireThat(
        typeof v === "string" && v.trim() && !v.startsWith("--"),
        "オプションの値がありません",
      );
      a[k] = v;
    } else a[k] = true;
  }
  if (op !== "verify" && op !== "upload") resolveDatabase(a.env);
  if (["verify", "restore", "audit", "upload"].includes(op))
    requireThat(a.backup, "--backup が必須");
  if (op === "restore") {
    requireThat(
      a.env === "prod" ? LABEL.test(a["approval-ref"] ?? "") : !a["approval-ref"],
      "prod の復元は本人承認を指す --approval-ref ID が必須（staging は指定不可）",
    );
    requireThat(
      !a["skip-pre-backup"] ||
        (a.env === "staging" &&
          LABEL.test(a.reason ?? "") &&
          a["pre-backup"] &&
          !a["pre-backup-label"]),
      "--skip-pre-backup は staging 実演だけ。別保全 --pre-backup と台帳理由ID --reason が必要",
    );
    requireThat(
      (!a.reason && !a["pre-backup"]) || a["skip-pre-backup"],
      "--pre-backup と --reason は明示した staging 実演例外だけ",
    );
    if (a["pre-backup-label"]) requireThat(LABEL.test(a["pre-backup-label"]), "保全ラベルが不正");
  }
  if (op === "audit")
    requireThat(
      ["content", "post-restore"].includes(a.mode ?? "content"),
      "監査モードは content または post-restore",
    );
  if (op === "prune")
    requireThat(!(a.execute && a["dry-run"]), "--dry-run と --execute は併用不可");
  return [op, a];
}
export async function runCli(argv, deps = {}) {
  const out = deps.out ?? ((r) => console.log(JSON.stringify(r)));
  const err = deps.err ?? ((s) => console.error(s));
  try {
    const [op, a] = parse(argv);
    const ctx = makeContext(deps);
    if (op === "upload") {
      const gen = await privateDir(a.backup),
        dir = await privateDir(path.dirname(gen));
      requireThat(GEN.test(path.basename(gen)), "世代名が不正");
      const r = await exclusive(dir, async () => {
        requireThat(
          !(await lstatIf(path.join(dir, RESTORE_HOLD))),
          "復元未確定中は再アップロードしません",
        );
        try {
          const x = await uploadVerified(ctx, gen);
          return {
            ok: true,
            backup: x.backup,
            sha256: x.manifest.data_sha256,
            drive_folder_id: x.drive_folder_id,
            storage_status: x.storage_status,
          };
        } catch (e) {
          throw new BackupError("upload 未完了／完了未確認: " + publicError(e));
        }
      });
      out(r);
      return 0;
    }
    if (op === "verify") {
      const x = await verifyBackup(a.backup);
      out({
        ok: true,
        env: x.manifest.env,
        sha256: x.manifest.data_sha256,
        restore_scope_sha256: RESTORE_SCOPE_SHA256,
        tables: x.manifest.tables,
      });
      return 0;
    }
    if (op === "audit") {
      const mode = a.mode ?? "content";
      if (a.env === "prod" && mode === "post-restore") {
        const { config } = await prodAuthority(ctx);
        ctx.target = {
          databaseName: config.database_name,
          databaseId: config.database_id,
          accountId: config.account_id,
        };
      }
      const r = await audit(ctx, a.env, await verifyBackup(a.backup), mode);
      out(r);
      return r.ok ? 0 : 1;
    }
    // Verify the source and refusal conditions before making any application state changes.
    const source = op === "restore" ? await verifyBackup(a.backup) : null;
    if (source)
      requireThat(source.manifest.env === a.env, "バックアップ環境と復元先が一致しません");
    const approval =
      source && a.env === "prod" ? await prodApproval(ctx, a["approval-ref"], source) : null;
    if (approval) ctx.target = approval;
    const dataRoot = a.store ?? ctx.root;
    if (op === "prune" && !(await lstatIf(path.resolve(dataRoot)))) {
      const d = a["keep-days"] ?? "30";
      requireThat(/^\d{1,5}$/.test(d), "保持日数が不正");
      olderThan(isoNow(ctx), ctx.now(), Number(d));
      out({ ok: true, env: a.env, dry_run: !a.execute, candidates: [], deleted: [], ignored: [] });
      return 0;
    }
    const root = await privateDir(dataRoot, op !== "prune");
    const wanted = path.join(root, a.env);
    if (op === "prune" && !(await lstatIf(wanted))) {
      const d = a["keep-days"] ?? "30";
      requireThat(/^\d{1,5}$/.test(d), "保持日数が不正");
      olderThan(isoNow(ctx), ctx.now(), Number(d));
      out({ ok: true, env: a.env, dry_run: !a.execute, candidates: [], deleted: [], ignored: [] });
      return 0;
    }
    const dir = await privateDir(wanted, op !== "prune");
    const work = async () => {
      if (op === "extract") {
        const x = await extract(ctx, a.env, dir, a.label ?? "auto");
        return {
          ok: true,
          backup: x.backup,
          drive_folder_id: x.drive_folder_id,
          storage_status: x.storage_status,
          sha256: x.manifest.data_sha256,
          tables: x.manifest.tables,
        };
      }
      if (op === "restore")
        return restore(ctx, a.env, source, dir, {
          skip: !!a["skip-pre-backup"],
          preLabel: a["pre-backup-label"],
          preBackup: a["pre-backup"],
          reason: a.reason,
          approval,
        });
      const d = a["keep-days"] ?? "30";
      requireThat(/^\d{1,5}$/.test(d), "保持日数が不正");
      olderThan(isoNow(ctx), ctx.now(), Number(d));
      return prune(ctx, a.env, dir, Number(d), !!a.execute);
    };
    const r = op === "prune" && !a.execute ? await work() : await exclusive(dir, work);
    out(r);
    if (!r.ok && op === "restore")
      err(
        r.stage === "local-terminal-unconfirmed"
          ? "リモート監査済み／ローカル終端保存未確認。開始票を保持し、止血・再実行禁止"
          : "復元後の監査が不一致。止血を維持してください",
      );
    return r.ok ? 0 : 1;
  } catch (e) {
    if (argv[0] === "verify") out({ ok: false, reason: publicError(e) });
    else err(publicError(e));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = await runCli(process.argv.slice(2));
