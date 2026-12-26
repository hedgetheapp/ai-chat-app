import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import fs, { lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALLOWLIST_VERSION,
  APP_DATABASES,
  APP_MIGRATION_SQL,
  MIGRATIONS,
  TABLE_NAMES,
  TABLES,
} from "./backup-allowlist.mjs";
import {
  CONTENT_TABLE_NAMES,
  frontStageRejection,
  makeWranglerInvoker,
  olderThan,
  planRestore,
  queryReadBatch,
  RESTORE_SCOPE_SHA256,
  resolveDatabase,
  runCli,
  selectPage,
  verifyBackup,
  WranglerInvokeError,
} from "./d1-backup.mjs";

const q = (x) => '"' + x + '"';
const checksum = (s) => createHash("sha256").update(s).digest("hex");
const canonical = (o) => JSON.stringify(o, null, 2) + "\n";
const expectedMigrationShas = Object.freeze([
  "26582936619111132d458dda44497a9fc038da5912f95c8cb21b8d5ba40fe401",
  "9ef3053d9c7e6f7a607e6955f3cd1ab962e7265e9430655752950c22e329dea2",
  "fe38b9af493820092569c1507f49a1c3e85312017d3aca5e8cfa1867712dfde2",
  "21558f4a29ecdef9915517c7758a40c732e9d4ae9412b22174d0c749d51b0fa6",
  "23f9dc96093ef3872c1a37b47b54d025efc0ae2cdedff35563262237ee99f5cc",
  "0c7690fda7c672544e85580a9053910bbc9dcee30ae47517c426eec92b1dc275",
  "6748a5627a4314b9182e30197ade6ff5f867c96aaf2b1febae0cb8e7cccff8e5",
  "f87312f27572968d375c07b7c20f9acacd4399bae5342a3ed5ff94d927ac79b8",
  "505564cf9d72f64943a81b316d3994a05a7d5244bad5a0309504bfb67a64b5b2",
  "0bcdbbfddfffaa9cbbba4dc64fc60e8ce07999158308508e4d0fcfa47d9325b0",
  "719b3f26d2a80c6d995f8eab54971d5fb2c1916fb6de14a6bf00713ec03ba532",
  "0d4b727c95af034236e05ac2dd2d613e0f82d58a3f8a09904ecc6efca9648643",
  "554fa2c706c20dcb8b9d0c1527f3059d828ddfe31a21bd3b751024514ed2af5c",
  "6ff9718375d7b530cc8f5d515187a9df49f3b01caff5579f69fa294ffdd8fd2f",
  "5bf6f5a6c86738eab6f925801a016c6df71a7f2211a91dea6c3ecafd862f6590",
  "b818610cd4a9463d2df49506b67bd40c2b6d99f431441e84b5d054ca5714325c",
  "36eff28463f5a7042d57c71c0bd32e5d0d768e6392f9546bf6abb62da002f179",
  "dd6c65a4c4be93971c0a6217d2516633f7047bec99a08b6812e007884b9fd870",
  "d941724058b80d625946295f57d0b204fd1ad7e4ed3fc4afcaa7589823bda353",
  "f1d0ccd2fda0dfd7ea30040faf73ea49cbc2af774692e1c01df899373a5de107",
]);
function database() {
  assert.deepEqual(APP_MIGRATION_SQL.map(checksum), expectedMigrationShas);
  const db = new DatabaseSync(":memory:");
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL);",
  );
  for (const n of MIGRATIONS) db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(n);
  for (const sql of APP_MIGRATION_SQL) db.exec(sql);
  return db;
}
function put(db, t, patch) {
  const d = TABLES[t];
  const vals = d.columns.map((c) =>
    Object.hasOwn(patch, c)
      ? patch[c]
      : d.notNull.includes(c)
        ? d.types[c] === "TEXT"
          ? "fixture"
          : 0
        : null,
  );
  db.prepare(
    "INSERT INTO " + q(t) + " (" + d.columns.map(q) + ") VALUES (" + d.columns.map(() => "?") + ")",
  ).run(...vals);
}
const sample = "本文。\nO'Reilly; -- 単なるテキスト\u0000残り🙂";
function seed(db) {
  put(db, "app_users", { id: "u", auth_subject_id: "fixture-subject-id" });
  put(db, "ai_providers", { id: "p", provider_key: "fixture-p" });
  put(db, "ai_members", { id: "m", provider_id: "p", theme_color: null });
  put(db, "projects", { id: "proj", name: "fixture-project" });
  put(db, "conversations", { id: "c1", project_id: "proj", scope_type: "main" });
  put(db, "conversations", {
    id: "c2",
    project_id: "proj",
    scope_type: "thread",
    parent_conversation_id: "c1",
  });
  db.exec("UPDATE conversations SET parent_conversation_id='c2' WHERE id='c1'");
  put(db, "messages", {
    id: "msg",
    conversation_id: "c1",
    server_seq: 1,
    turn_seq: 1,
    content_md: sample,
    sender_type: "user",
  });
  put(db, "ai_execution_sessions", {
    id: "ses",
    provider_id: "p",
    member_id: "m",
    conversation_id: "c1",
    session_mode: "server_managed_aux",
    continuity_state: "clean",
    provider_session_id: "fixture-old-provider-id",
  });
  put(db, "ai_jobs", {
    id: "job",
    message_id: "msg",
    conversation_id: "c1",
    turn_group_id: "msg",
    target_member_id: "m",
    provider_id: "p",
    job_type: "chat_reply",
    status: "running",
    execution_session_id: "ses",
    lease_token: "fixture-old-lease",
  });
  put(db, "ai_jobs", {
    id: "job2",
    message_id: "msg",
    conversation_id: "c1",
    turn_group_id: "msg",
    target_member_id: "m",
    provider_id: "p",
    job_type: "chat_reply",
    status: "completed",
    baton_source_job_id: "job",
  });
  db.exec("UPDATE ai_jobs SET baton_source_job_id='job2' WHERE id='job'");
  put(db, "documents", { id: "d1", author_type: "user", title: "note" });
  put(db, "documents", {
    id: "d2",
    author_type: "user",
    title: "note2",
    base_document_id: "d1",
    base_document_revision: 1,
  });
  db.exec("UPDATE documents SET base_document_id='d2' WHERE id='d1'");
}
const driveRoot = "1iGHQRmUASxKcTEFQMT_ZI6eXVKchjIi4";
const driveMime = "application/vnd.google-apps.folder";
function fixtureDrive() {
  const folders = new Map(),
    log = [];
  const f = {
    log,
    folders,
    writes: [],
    scenario: null,
    inspect: null,
    async invoke(a, wantsJson) {
      const cmd = a[1] === "+upload" ? "upload" : a[2];
      log.push(cmd);
      if (cmd === "create" || cmd === "upload") f.writes.push(cmd === "create" ? cmd : a[6]);
      if (f.inspect) await f.inspect(cmd, a);
      const arg = (flag) => JSON.parse(a[a.indexOf(flag) + 1]);
      if (cmd === "get") {
        const { fileId, fields } = arg("--params");
        if (fileId !== driveRoot) {
          assert.ok(
            fields.split(",").includes("description") && fields.split(",").includes("parents"),
          );
          if (f.scenario === "unreadable") throw Error("PRIVATE_CHILD_STDERR");
          const { name, mimeType, parents, description } = folders.get(fileId);
          return { id: fileId, name, mimeType, parents, description, trashed: false };
        }
        if (f.scenario === "missing") throw Error("PRIVATE_CHILD_STDERR");
        return { id: driveRoot, mimeType: driveMime, trashed: f.scenario === "trashed" };
      }
      if (cmd === "create") {
        const data = arg("--json");
        assert.deepEqual(data.parents, [driveRoot]);
        assert.equal(data.mimeType, driveMime);
        assert.equal(arg("--params").ignoreDefaultVisibility, true);
        const id = "fold_" + String(folders.size + 1);
        folders.set(id, { ...data, files: [] });
        if (f.scenario === "lost-create") throw Error("PRIVATE_CHILD_STDERR");
        return f.scenario === "bad-create" ? {} : { id };
      }
      if (cmd === "list") {
        const { q } = arg("--params");
        if (q.startsWith("'" + driveRoot + "' in parents")) {
          if (f.scenario === "hide-folder") return { files: [] };
          return {
            files: [...folders.entries()]
              .filter(([, d]) => q.includes("name='" + d.name + "'"))
              .map(([id, d]) => ({ id, name: d.name })),
          };
        }
        const id = q.split("'")[1];
        assert.ok(folders.has(id));
        if (f.scenario === "hide-data") return { files: [] };
        const rows = folders.get(id).files.map((x) => ({ ...x }));
        if (f.scenario === "size" && rows.length === 2) rows[0].size = "999999";
        return { files: rows };
      }
      assert.equal(cmd, "upload");
      assert.equal(wantsJson, false);
      assert.equal(a[3], "--parent");
      assert.equal(a[5], "--name");
      const n = a[6];
      assert.ok(path.isAbsolute(a[2]));
      assert.equal(path.basename(a[2]), n);
      const folder = folders.get(a[4]);
      assert.ok(folder);
      assert.ok(!folder.files.some((x) => x.name === n));
      if (f.scenario === "partial" && n === "manifest.json") throw Error("PRIVATE_CHILD_STDERR");
      folder.files.push({
        id: "file_" + n.split(".")[0],
        name: n,
        size: String((await lstat(a[2])).size),
      });
      if (f.scenario === "lost-data" && n === "data.sql") throw Error("PRIVATE_CHILD_STDERR");
      return undefined;
    },
  };
  return f;
}
async function rig(t, shouldSeed = true, env = "staging") {
  const dir = await mkdtemp(path.join(process.env.T29_TEST_TMP ?? tmpdir(), "t29-unit-"));
  const db = database();
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  if (shouldSeed) seed(db);
  const log = [],
    out = [],
    err = [];
  let time = new Date("2026-12-20T00:00:00.000Z"),
    hook = null;
  async function execute(dbName, sql, target) {
    log.push({ db: dbName, sql, target });
    assert.equal(dbName, APP_DATABASES[env]);
    if (hook) {
      const r = hook(sql);
      if (r !== undefined) return r;
    }
    const s = db.prepare(sql);
    if (s.columns().length) return [{ success: true, results: s.all() }];
    s.run();
    return [{ success: true, results: [] }];
  }
  const drive = fixtureDrive();
  const deps = {
    execute,
    invokeDrive: drive.invoke,
    resolveIdentity: (dbName, target) => [
      { name: dbName, uuid: target.databaseId, account_id: target.accountId },
    ],
    defaultStore: dir,
    now: () => new Date(time),
    out: (r) => out.push(r),
    err: (s) => err.push(s),
  };
  async function cli(args, expected = 0) {
    const code = await runCli(args, deps);
    assert.equal(code, expected, JSON.stringify({ args, err: [...err] }));
    const r = out.at(-1);
    return r;
  }
  return {
    dir,
    drive,
    db,
    log,
    out,
    err,
    deps,
    cli,
    env,
    setTime: (s) => {
      time = new Date(s);
    },
    hook: (f) => {
      hook = f;
    },
  };
}
const extract = (r, label = "auto") => r.cli(["extract", "--env", r.env, "--label", label]);
const manifestPath = (p) => path.join(p, "manifest.json");
const sqlPath = (p) => path.join(p, "data.sql");
const mutations = (r) => r.log.filter(({ sql }) => /^(DELETE|UPDATE|INSERT) /i.test(sql));
async function rewriteSql(p, change) {
  const orig = await readFile(sqlPath(p), "utf8");
  const s = change(orig);
  const m = JSON.parse(await readFile(manifestPath(p), "utf8"));
  m.data_bytes = Buffer.byteLength(s);
  m.data_sha256 = checksum(s);
  await writeFile(sqlPath(p), s);
  await writeFile(manifestPath(p), JSON.stringify(m, null, 2) + "\n");
}

test("database enum rejects AUTH / arbitrary names / prototype names", () => {
  assert.equal(resolveDatabase("staging"), "ai-chat-app-app-staging");
  assert.equal(resolveDatabase("prod"), "ai-chat-app-app-prod");
  for (const s of [
    "AUTH_DB",
    "ai-chat-app-auth-prod",
    "x",
    "__proto__",
    "constructor",
    "Staging",
    "prod;DELETE",
  ])
    assert.throws(() => resolveDatabase(s));
  assert.equal(TABLE_NAMES.length, 33);
});
test("SQL: explicit columns and NULL projection; no extra columns, no arbitrary table or offsets", () => {
  const sql = selectPage("ai_jobs", 500);
  assert.match(sql, /NULL AS "lease_token"/);
  assert.doesNotMatch(sql, /"lease_token"[^, ]*\s+(ASC|DESC)/i);
  assert.doesNotMatch(sql, /password|refresh_token|SELECT \*/);
  assert.match(selectPage("ai_execution_sessions", 0), /NULL AS "provider_session_id"/);
  assert.match(
    selectPage("task_list_versions", 500),
    /ORDER BY "owner_type", "scheduled_date", "version" LIMIT 500 OFFSET 500/,
  );
  assert.throws(() => selectPage("session", 0));
  assert.throws(() => selectPage("ai_jobs", -1));
});
test("extract and verify: bona fide round trip, private files, two nullifications", async (t) => {
  const r = await rig(t);
  const x = await extract(r);
  const v = await verifyBackup(x.backup);
  assert.equal(v.manifest.env, "staging");
  assert.equal(v.manifest.tables.length, 33);
  assert.equal(v.rows.ai_jobs[0][TABLES.ai_jobs.columns.indexOf("lease_token")], null);
  assert.equal(
    v.rows.ai_execution_sessions[0][
      TABLES.ai_execution_sessions.columns.indexOf("provider_session_id")
    ],
    null,
  );
  assert.equal(v.rows.messages[0][TABLES.messages.columns.indexOf("content_md")], sample);
  const sql = await readFile(sqlPath(x.backup), "utf8");
  for (const needle of ["fixture-old-lease", "fixture-old-provider-id"]) {
    assert.ok(!sql.includes(needle));
    assert.ok(!sql.includes(Buffer.from(needle).toString("hex")));
  }
  for (const p of [x.backup, sqlPath(x.backup), manifestPath(x.backup)])
    assert.equal((await lstat(p)).mode & 0o077, 0);
  await r.cli(["verify", "--backup", x.backup]);
  assert.equal(mutations(r).length, 0);
});
test("paging has no omission after 500; identical generation never overwritten", async (t) => {
  const r = await rig(t, false);
  r.db.exec("BEGIN");
  for (let i = 0; i < 1001; i++)
    put(r.db, "app_users", { id: "u" + i, auth_subject_id: "subject-" + i });
  r.db.exec("COMMIT");
  const x = await extract(r);
  const offsets = r.log
    .filter(({ sql }) => sql.startsWith('SELECT "id", "auth_subject_id"'))
    .map(({ sql }) => Number(sql.match(/ OFFSET (\d+)/)[1]));
  assert.deepEqual(offsets, [0, 500, 1000]);
  assert.equal(x.tables.find((x) => x.name === "app_users").rows, 1001);
  const old = await readFile(sqlPath(x.backup));
  await r.cli(["extract", "--env", "staging"], 1);
  assert.deepEqual(await readFile(sqlPath(x.backup)), old);
});
test("tampered data bytes and rehashed forbidden tables, extra columns or SQL still fail", async (t) => {
  const r = await rig(t);
  const a = await extract(r, "raw-byte");
  await fs.appendFile(sqlPath(a.backup), "\n");
  assert.equal((await r.cli(["verify", "--backup", a.backup], 1)).ok, false);
  for (const [label, change] of [
    ["auth", (s) => s + 'INSERT INTO "session" ("id") VALUES (NULL);\n'],
    [
      "extra",
      (s) =>
        s.replace('INSERT INTO "app_users" ("id"', 'INSERT INTO "app_users" ("password", "id"'),
    ],
    ["sql", (s) => s + 'DELETE FROM "projects";\n'],
    ["count", (s) => s.replace(/^INSERT INTO "messages".*\n/m, "")],
    ["value", (s) => s.replace("AS TEXT)", "AS BLOB)")],
  ]) {
    const x = await extract(r, label);
    await rewriteSql(x.backup, change);
    assert.equal((await r.cli(["verify", "--backup", x.backup], 1)).ok, false);
  }
});
test("bad projected column or fake returned token: incomplete, no values leaked", async (t) => {
  const r = await rig(t);
  r.hook((sql) =>
    sql.startsWith("SELECT ") && sql.includes('NULL AS "lease_token"')
      ? [{ success: true, results: [{ lease_token: "untrusted-fixture-secret" }] }]
      : undefined,
  );
  await r.cli(["extract", "--env", "staging"], 1);
  assert.doesNotMatch(JSON.stringify([r.out, r.err]), /untrusted-fixture-secret/);
  const roots = (await readdir(path.join(r.dir, "staging"))).filter((n) => n.startsWith("backup-"));
  assert.equal(roots.length, 1);
  assert.equal(
    (await r.cli(["verify", "--backup", path.join(r.dir, "staging", roots[0])], 1)).ok,
    false,
  );
});
test("prod guard and staging exception fail before any D1 call", async (t) => {
  const r = await rig(t);
  for (const args of [
    ["restore", "--env", "prod", "--backup", "irrelevant"],
    [
      "restore",
      "--env",
      "prod",
      "--backup",
      "irrelevant",
      "--approval-ref",
      "ref1",
      "--skip-pre-backup",
      "--reason",
      "drill",
    ],
    ["restore", "--env", "staging", "--backup", "irrelevant", "--skip-pre-backup"],
    [
      "restore",
      "--env",
      "staging",
      "--backup",
      "irrelevant",
      "--skip-pre-backup",
      "--reason",
      "x",
      "--pre-backup-label",
      "y",
    ],
    ["extract", "--env", "session"],
  ])
    await r.cli(args, 1);
  assert.equal(r.log.length, 0);
});
test("restore pre-backup, FK-safe self links, safety transitions, and read-only re-audit", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "drill");
  r.setTime("2026-12-20T00:00:01.000Z");
  r.db.exec("UPDATE ai_jobs SET status='completed' WHERE id='job';");
  put(r.db, "projects", { id: "later", name: "later" });
  const s = await r.cli([
    "restore",
    "--backup",
    x.backup,
    "--env",
    "staging",
    "--pre-backup-label",
    "preserve",
  ]);
  assert.deepEqual(s.safety, { manual_review: 1, dirty_uncommitted: 1 });
  assert.equal(s.remote_audit_ok, true);
  assert.equal(s.local_terminal_saved, true);
  assert.equal(s.archive_confirmed, true);
  assert.equal(s.resume_authorized, false);
  await assert.rejects(lstat(path.join(r.dir, "staging", ".restore-incomplete.json")));
  const before = await verifyBackup(s.pre_backup);
  assert.ok(before.rows.projects.some((row) => row[0] === "later"));
  assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE id=?").get("later").n, 0);
  assert.deepEqual(
    r.db.prepare("SELECT status,lease_token FROM ai_jobs WHERE id=?").get("job").status,
    "manual_review",
  );
  assert.equal(
    r.db.prepare("SELECT lease_token FROM ai_jobs WHERE id=?").get("job").lease_token,
    null,
  );
  assert.equal(
    r.db.prepare("SELECT continuity_state FROM ai_execution_sessions WHERE id=?").get("ses")
      .continuity_state,
    "dirty_uncommitted",
  );
  assert.equal(
    r.db.prepare("SELECT parent_conversation_id FROM conversations WHERE id=?").get("c1")
      .parent_conversation_id,
    "c2",
  );
  assert.equal(
    r.db.prepare("SELECT baton_source_job_id FROM ai_jobs WHERE id=?").get("job")
      .baton_source_job_id,
    "job2",
  );
  assert.equal(
    r.db.prepare("SELECT base_document_id FROM documents WHERE id=?").get("d1").base_document_id,
    "d2",
  );
  assert.equal((await r.cli(["audit", "--env", "staging", "--backup", x.backup])).ok, true);
  r.db.exec("UPDATE projects SET name='unexpected drift' WHERE id='proj'");
  assert.equal((await r.cli(["audit", "--env", "staging", "--backup", x.backup], 1)).ok, false);
});
test("remote schema drift / cross-environment read back / symlink backup produce no write", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "source");
  r.log.length = 0;
  await r.cli(
    ["restore", "--env", "prod", "--approval-ref", "fixture-ref", "--backup", x.backup],
    1,
  );
  assert.equal(r.log.length, 0);
  const p = path.join(r.dir, "backlink");
  await symlink(x.backup, p, "dir");
  await r.cli(["restore", "--env", "staging", "--backup", p], 1);
  assert.equal(r.log.length, 0);
  r.db.exec("CREATE TRIGGER drift AFTER DELETE ON projects BEGIN SELECT 1; END");
  await r.cli(["restore", "--env", "staging", "--backup", x.backup], 1);
  assert.equal(mutations(r).length, 0);
});
test("oversize payload blocks before any delete under the specified transport", async (t) => {
  const r = await rig(t);
  r.db.prepare("UPDATE messages SET content_md=? WHERE id='msg'").run("x".repeat(60_000));
  const x = await extract(r, "large");
  r.log.length = 0;
  await r.cli(["restore", "--env", "staging", "--backup", x.backup], 1);
  assert.equal(mutations(r).length, 0);
  assert.match(r.err.at(-1), /上限/);
});
test("confirmed staging drill override; partial write is never retried and retains hold marker", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "drill");
  const witness = await extract(r, "prior");
  let called = 0;
  r.hook((sql) =>
    /^DELETE /.test(sql) && ++called === 2
      ? (() => {
          throw Error("sensitive mocked child output");
        })()
      : undefined,
  );
  await r.cli(
    [
      "restore",
      "--env",
      "staging",
      "--backup",
      x.backup,
      "--skip-pre-backup",
      "--pre-backup",
      witness.backup,
      "--reason",
      "synthetic-drill",
    ],
    1,
  );
  assert.equal(called, 2);
  assert.match(r.err.at(-1), /反映範囲不明/);
  assert.doesNotMatch(r.err.at(-1), /sensitive mocked/);
  const m = JSON.parse(
    await readFile(path.join(r.dir, "staging", ".restore-incomplete.json"), "utf8"),
  );
  assert.equal(m.skip_pre_backup, true);
  assert.equal(m.skip_reason, "synthetic-drill");
  assert.equal(m.pre_backup, witness.backup);
  assert.equal(m.pre_backup_sha256, witness.sha256);
  assert.equal(m.source_sha256, x.sha256);
  assert.ok(
    !(await readdir(path.join(r.dir, "staging"))).some((k) => k.startsWith(".restore-terminal-")),
  );
  r.log.length = 0;
  await r.cli(["restore", "--env", "staging", "--backup", x.backup], 1);
  assert.equal(mutations(r).length, 0);
  await r.cli(["prune", "--env", "staging", "--execute"], 1);
});
test("keep-days strict UTC boundary; dry run preserves old, young, and invalid generations", async (t) => {
  const r = await rig(t, false);
  r.setTime("2026-11-19T23:59:59.999Z");
  const old = await extract(r, "old");
  r.setTime("2026-11-20T00:00:00.000Z");
  const boundary = await extract(r, "boundary");
  r.setTime("2026-11-20T00:00:00.001Z");
  const young = await extract(r, "young");
  const directory = path.join(r.dir, "staging");
  const ignored = path.join(directory, "backup-20261119T235959998Z-not-verified");
  await mkdir(ignored, { mode: 0o700 });
  const link = path.join(directory, "backup-20261119T235959997Z-link");
  await symlink(old.backup, link, "dir");
  r.setTime("2026-12-20T00:00:00.000Z");
  assert.equal(
    olderThan("2026-11-20T00:00:00.000Z", new Date("2026-12-20T00:00:00.000Z"), 30),
    false,
  );
  const dry = await r.cli(["prune", "--env", "staging"]);
  assert.deepEqual(dry.candidates, [path.basename(old.backup)]);
  assert.deepEqual(dry.deleted, []);
  assert.ok((await lstat(old.backup)).isDirectory());
  const apply = await r.cli(["prune", "--env", "staging", "--execute"]);
  assert.deepEqual(apply.deleted, [path.basename(old.backup)]);
  await assert.rejects(lstat(old.backup));
  for (const p of [boundary.backup, young.backup, ignored, link]) assert.ok(await lstat(p));
});

const stagingRestore = (x) => ["restore", "--env", "staging", "--backup", x.backup];
const stagingAudit = (x, mode) => [
  "audit",
  "--env",
  "staging",
  "--mode",
  mode,
  "--backup",
  x.backup,
];
const holdPath = (r) => path.join(r.dir, r.env, ".restore-incomplete.json");

test("only current preservation has an oversize row: never delete and keep original", async (t) => {
  const r = await rig(t);
  const source = await extract(r, "small-source");
  r.db.prepare("UPDATE messages SET content_md=? WHERE id='msg'").run("y".repeat(62_000));
  r.log.length = 0;
  await r.cli(stagingRestore(source), 1);
  assert.equal(mutations(r).length, 0);
  assert.match(r.err.at(-1), /直前保全.*上限/);
  assert.equal(
    r.db.prepare("SELECT length(content_md) AS n FROM messages WHERE id='msg'").get().n,
    62_000,
  );
  await assert.rejects(lstat(holdPath(r)));
});

test("staging drill needs different same-environment verified and restorable preservation", async (t) => {
  const r = await rig(t);
  const source = await extract(r, "intended");
  const malformed = await extract(r, "unproven");
  await fs.appendFile(sqlPath(malformed.backup), "\n");
  r.db.prepare("UPDATE messages SET content_md=? WHERE id='msg'").run("z".repeat(64_000));
  const oversize = await extract(r, "too-large");
  const prod = await rig(t, true, "prod");
  const foreign = await extract(prod, "other-env");
  for (const backup of [null, source.backup, malformed.backup, oversize.backup, foreign.backup]) {
    r.log.length = 0;
    const flags = backup ? ["--pre-backup", backup] : [];
    await r.cli(
      [...stagingRestore(source), "--skip-pre-backup", "--reason", "u03-drill", ...flags],
      1,
    );
    assert.equal(mutations(r).length, 0);
    await assert.rejects(lstat(holdPath(r)));
  }
});

async function mockApproval(r, source, ref, overrides = {}) {
  const root = path.join(r.dir, "trusted-test-only");
  await mkdir(root, { mode: 0o700, recursive: true });
  const trust = {
    version: 1,
    database_name: APP_DATABASES.prod,
    database_id: "aaaaaaaa-1111-2222-3333-444444444444",
    account_id: "a".repeat(32),
    public_key_pem: "synthetic-verifier-input-never-a-key",
  };
  await writeFile(path.join(root, "authority.json"), canonical(trust), { mode: 0o600 });
  const st = {
    version: 1,
    operation: "t29-prod-restore-v1",
    ref,
    env: "prod",
    database_name: trust.database_name,
    database_id: trust.database_id,
    account_id: trust.account_id,
    data_sha256: source.sha256,
    scope_sha256: RESTORE_SCOPE_SHA256,
    approved_at: "2026-12-19T23:00:00.000Z",
    expires_at: "2026-12-20T00:30:00.000Z",
    ...overrides,
  };
  const signature = Buffer.alloc(64, 23);
  await writeFile(
    path.join(root, ref + ".json"),
    canonical({ statement: st, signature: signature.toString("base64url") }),
    { mode: 0o600 },
  );
  r.deps.trust = {
    root,
    verify: (key, m, sig) =>
      key === trust.public_key_pem && m.equals(Buffer.from(canonical(st))) && sig.equals(signature),
  };
  return { root, trust };
}

test("prod refuses unresolved approval, wrong target/env/scope/digest, expired or nonverifying record before any D1 call", async (t) => {
  const r = await rig(t, true, "prod");
  const source = await extract(r, "signed-source");
  const args = (ref) => [
    "restore",
    "--env",
    "prod",
    "--backup",
    source.backup,
    "--approval-ref",
    ref,
  ];
  r.log.length = 0;
  await mockApproval(r, source, "only-in-fixtures");
  await r.cli(args("missing"), 1);
  for (const [field, value] of [
    ["database_name", APP_DATABASES.staging],
    ["env", "staging"],
    ["account_id", "b".repeat(32)],
    ["database_id", "bbbbbbbb-1111-2222-3333-444444444444"],
    ["data_sha256", "e".repeat(64)],
    ["scope_sha256", "e".repeat(64)],
    ["expires_at", "2026-12-20T00:00:00.000Z"],
  ]) {
    await mockApproval(r, source, "wrong", { [field]: value });
    await r.cli(args("wrong"), 1);
  }
  await mockApproval(r, source, "bad-signature");
  r.deps.trust.verify = () => false;
  await r.cli(args("bad-signature"), 1);
  assert.equal(r.log.length, 0);
  await assert.rejects(lstat(holdPath(r)));
});

test("positive prod approval is tied to attempt, target, content and scope and cannot be reused", async (t) => {
  const r = await rig(t, true, "prod");
  const source = await extract(r, "approved");
  const { trust } = await mockApproval(r, source, "approved-r1");
  const args = [
    "restore",
    "--env",
    "prod",
    "--backup",
    source.backup,
    "--approval-ref",
    "approved-r1",
  ];
  r.log.length = 0;
  const restored = await r.cli(args);
  assert.equal(restored.ok, true);
  const writes = mutations(r);
  assert.ok(writes.length > 0);
  assert.ok(
    writes.every(
      (x) => x.target.accountId === trust.account_id && x.target.databaseId === trust.database_id,
    ),
  );
  const dir = path.join(r.dir, "prod");
  const startFile = (await readdir(dir)).find((n) => n.startsWith(".restore-start-"));
  const trace = JSON.parse(await readFile(path.join(dir, startFile), "utf8"));
  assert.equal(trace.approval.ref, "approved-r1");
  assert.equal(trace.approval.scope_sha256, RESTORE_SCOPE_SHA256);
  assert.equal(trace.approval.database_id, trust.database_id);
  assert.ok(/^[a-f0-9]{64}$/.test(trace.approval.record_sha256));
  assert.equal(trace.pre_backup_sha256, restored.pre_backup_sha256);
  r.log.length = 0;
  await r.cli(args, 1);
  assert.equal(r.log.length, 0);
});

test("standalone audit separates business content from exact safe states and two value-free counters", async (t) => {
  const r = await rig(t);
  const source = await extract(r, "audit-example");
  r.log.length = 0;
  const partial = await r.cli(stagingAudit(source, "content"));
  assert.equal(partial.content_match, true);
  assert.equal(partial.restore_safety, "not-checked");
  assert.equal(partial.old_identifiers_absent, null);
  assert.equal(partial.release_evidence, false);
  const unsafe = await r.cli(stagingAudit(source, "post-restore"), 1);
  assert.deepEqual(unsafe.identifier_counts, {
    nonnull_job_leases: 1,
    nonnull_provider_sessions: 1,
  });
  assert.equal(unsafe.old_identifiers_absent, false);
  assert.equal(unsafe.release_evidence, false);
  assert.equal(mutations(r).length, 0);
  await r.cli(stagingRestore(source));
  const ok = await r.cli(stagingAudit(source, "post-restore"));
  assert.equal(ok.restore_safety, "verified");
  assert.equal(ok.release_evidence, true);
  assert.equal(ok.resume_authorized, false);
  r.db.exec("UPDATE ai_jobs SET status='queued' WHERE id='job2';");
  const altered = await r.cli(stagingAudit(source, "post-restore"), 1);
  assert.equal(altered.content_match, true);
  assert.equal(altered.old_identifiers_absent, true);
  assert.equal(altered.tables.find((e) => e.name === "ai_jobs").safety_match, false);
  r.db.exec(
    "UPDATE ai_jobs SET status='completed' WHERE id='job2'; UPDATE ai_execution_sessions SET continuity_state='closed' WHERE id='ses';",
  );
  const alteredSession = await r.cli(stagingAudit(source, "post-restore"), 1);
  assert.equal(alteredSession.content_match, true);
  assert.equal(
    alteredSession.tables.find((e) => e.name === "ai_execution_sessions").safety_match,
    false,
  );
});

test("migration DDL mock: hidden generated column / unpinned CHECK both reject before any write", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "real-ddl-source");
  r.hook((sql) => {
    if (!sql.startsWith("SELECT name, type, tbl_name, sql FROM sqlite_schema")) return;
    const record = r.db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
    const projects = record.find((row) => row.type === "table" && row.name === "projects");
    projects.sql = projects.sql.replace(/\)\s*$/, " , CHECK (length(name) < 32))");
    return [{ success: true, results: record }];
  });
  r.log.length = 0;
  await r.cli(stagingRestore(x), 1);
  assert.match(r.err.at(-1), /固定APP DDLが不一致/);
  assert.equal(mutations(r).length, 0);
  r.hook(null);
  r.db.exec(
    "ALTER TABLE projects ADD COLUMN fixture_generated TEXT GENERATED ALWAYS AS (name) VIRTUAL;",
  );
  r.log.length = 0;
  await r.cli(stagingRestore(x), 1);
  assert.match(r.err.at(-1), /固定APP DDLが不一致/);
  assert.equal(mutations(r).length, 0);
});

test("remote audited but local terminal directory sync fails: guard kept, no blind retry", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "to-restore");
  r.deps.syncTerminal = async () => {
    throw new Error("synthetic terminal durability fault");
  };
  r.log.length = 0;
  const pending = await r.cli(stagingRestore(x), 1);
  assert.equal(pending.stage, "local-terminal-unconfirmed");
  assert.equal(pending.remote_audit_ok, true);
  assert.equal(pending.local_terminal_saved, false);
  assert.equal(pending.must_keep_stopped, true);
  assert.match(r.err.at(-1), /ローカル終端保存未確認/);
  assert.doesNotMatch(r.err.at(-1), /反映範囲不明/);
  assert.equal(mutations(r).filter(({ sql }) => sql.startsWith("DELETE")).length, 33);
  const hold = JSON.parse(await readFile(holdPath(r), "utf8"));
  const visible = path.join(r.dir, r.env, ".restore-terminal-" + hold.attempt + ".json");
  assert.ok(await lstat(visible));
  assert.equal(hold.source_sha256, x.sha256);
  r.log.length = 0;
  await r.cli(stagingRestore(x), 1);
  assert.equal(mutations(r).length, 0);
  assert.ok(await lstat(holdPath(r)));
});

for (const [table, column] of [
  ["ai_jobs", "lease_token"],
  ["ai_execution_sessions", "provider_session_id"],
]) {
  test("exact response shape still rejects forbidden non-NULL value: " + column, async (t) => {
    const r = await rig(t);
    r.hook((sql) => {
      if (sql !== selectPage(table, 0)) return;
      const result = r.db
        .prepare(sql)
        .all()
        .map((row) => ({ ...row, [column]: "synthetic-marker-not-a-secret" }));
      assert.ok(result.length > 0);
      assert.deepEqual(Object.keys(result[0]), TABLES[table].columns);
      return [{ success: true, results: result }];
    });
    await r.cli(["extract", "--env", "staging"], 1);
    assert.match(r.err.at(-1), new RegExp("値の型またはNULL化が不正: " + table + "\\." + column));
    assert.doesNotMatch(JSON.stringify([r.out, r.err]), /synthetic-marker-not-a-secret/);
    assert.equal(mutations(r).length, 0);
  });
}

const prodRestore = (source, ref) => [
  "restore",
  "--env",
  "prod",
  "--backup",
  source.backup,
  "--approval-ref",
  ref,
];

// Substitute only the child-process boundary. The real candidate still constructs
// the fixed config, parses the provider list and decides if any SQL can be issued.
function mockBoundTransport(r, trust, listRows) {
  const executeSql = r.deps.execute;
  delete r.deps.execute;
  delete r.deps.resolveIdentity;
  const calls = [];
  r.deps.invokeWrangler = async (args, options) => {
    assert.deepEqual(args.slice(0, 3), ["-y", "wrangler@4.171.1", "d1"]);
    assert.equal(options.shell, false);
    assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, trust.account_id);
    assert.equal(args.at(-2), "--config");
    const file = args.at(-1);
    assert.equal(path.dirname(file), options.cwd);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    const config = JSON.parse(await readFile(file, "utf8"));
    assert.equal(config.account_id, trust.account_id);
    assert.deepEqual(config.d1_databases, [
      {
        binding: "T29_FIXED_APP_DB",
        database_name: trust.database_name,
        database_id: trust.database_id,
      },
    ]);
    const rows = [{ name: trust.database_name, uuid: trust.database_id }];
    if (args[3] === "list") {
      assert.deepEqual(args.slice(3, -2), ["list", "--json"]);
      calls.push({ kind: "metadata", config: file });
      return listRows ? listRows(rows) : rows;
    }
    assert.deepEqual(args.slice(3, 9), [
      "execute",
      "T29_FIXED_APP_DB",
      "--remote",
      "--json",
      "--command",
      args[8],
    ]);
    assert.equal(args.length, 11);
    assert.equal(calls.at(-1)?.kind, "metadata");
    assert.equal(calls.at(-1)?.config, file);
    const sql = args[8];
    calls.push({ kind: "sql", sql, config: file });
    const target = {
      databaseName: config.d1_databases[0].database_name,
      databaseId: config.d1_databases[0].database_id,
      accountId: config.account_id,
    };
    const responses = [];
    for (const statement of splitFixtureCommand(sql)) {
      responses.push(...(await executeSql(trust.database_name, statement, target)));
    }
    return responses;
  };
  return calls;
}

test("same name and exact DDL do not authorize a different or unresolved real DB ID", async (t) => {
  const r = await rig(t, true, "prod");
  const source = await extract(r, "bound-source");
  const { trust } = await mockApproval(r, source, "bound-mismatch");
  const sameDdl = database();
  t.after(() => sameDdl.close());
  const ddl = "SELECT name,sql FROM sqlite_schema ORDER BY name";
  assert.deepEqual(sameDdl.prepare(ddl).all(), r.db.prepare(ddl).all());
  let returned = [{ name: trust.database_name, uuid: "bbbbbbbb-1111-2222-3333-444444444444" }];
  const calls = mockBoundTransport(r, trust, () => returned);
  const args = prodRestore(source, "bound-mismatch");
  r.log.length = 0;
  for (const view of [
    returned,
    [],
    [{ name: trust.database_name, uuid: trust.database_id, account_id: "b".repeat(32) }],
  ]) {
    returned = view;
    await r.cli(args, 1);
    assert.match(r.err.at(-1), /APP_DB 実 ID/);
    assert.equal(mutations(r).length, 0);
    assert.equal(r.log.length, 0);
    await assert.rejects(lstat(holdPath(r)));
  }
  assert.deepEqual(
    calls.map((row) => row.kind),
    ["metadata", "metadata", "metadata"],
  );
  assert.equal(r.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("approval expiring during the durable start barrier or last account lookup issues zero writes", async (t) => {
  for (const failAt of ["local-sync", "last-lookup"]) {
    const r = await rig(t, true, "prod");
    const source = await extract(r, "expiry-source");
    const ref = "bound-expiry";
    const expiresAt = "2026-12-20T00:01:00.000Z";
    const { trust } = await mockApproval(r, source, ref, { expires_at: expiresAt });
    let synced = false;
    let observedPostBarrier = false;
    const used = path.join(r.dir, "prod", ".restore-approval-" + checksum(ref) + ".json");
    r.deps.syncStart = async (dir) => {
      assert.equal(JSON.parse(await readFile(holdPath(r), "utf8")).phase, "write-may-start");
      assert.equal(JSON.parse(await readFile(used, "utf8")).approval.ref, ref);
      const f = await fs.open(dir, "r");
      try {
        await f.sync();
      } finally {
        await f.close();
      }
      synced = true;
      if (failAt === "local-sync") r.setTime(expiresAt);
    };
    const calls = mockBoundTransport(r, trust, async (rows) => {
      if (synced) {
        observedPostBarrier = true;
        assert.equal(JSON.parse(await readFile(holdPath(r), "utf8")).approval.ref, ref);
        if (failAt === "last-lookup") r.setTime(expiresAt);
      }
      return rows;
    });
    r.log.length = 0;
    const args = prodRestore(source, ref);
    await r.cli(args, 1);
    assert.ok(observedPostBarrier);
    assert.match(r.err.at(-1), /発行直前に本人承認が失効。破壊書込みなし/);
    assert.match(r.err.at(-1), /発行を試みた文数 0/);
    assert.equal(mutations(r).length, 0);
    assert.equal(calls.at(-1).kind, "metadata");
    const held = await readFile(holdPath(r));
    const consumed = await readFile(used);
    const count = calls.length;
    await r.cli(args, 1);
    assert.equal(calls.length, count);
    assert.deepEqual(await readFile(holdPath(r)), held);
    assert.deepEqual(await readFile(used), consumed);
  }
});

test("durable in-window restore uses the signed account and real-ID binding for every call", async (t) => {
  const r = await rig(t, true, "prod");
  const source = await extract(r, "bound-positive");
  const ref = "bound-live-id";
  const { trust } = await mockApproval(r, source, ref);
  const calls = mockBoundTransport(r, trust);
  r.log.length = 0;
  const result = await r.cli(prodRestore(source, ref));
  assert.equal(result.remote_audit_ok, true);
  assert.equal(result.local_terminal_saved, true);
  assert.equal(result.resume_authorized, false);
  const writes = mutations(r);
  assert.equal(writes.filter(({ sql }) => sql.startsWith("DELETE")).length, 33);
  assert.ok(writes.some(({ sql }) => sql.startsWith("INSERT")));
  assert.ok(writes.some(({ sql }) => sql.startsWith("UPDATE")));
  assert.equal(result.submitted, writes.length);
  const commands = calls.filter((entry) => entry.kind === "sql");
  assert.equal(calls.length, 2 * commands.length);
  assert.ok(commands.length < r.log.length);
  assert.deepEqual(
    commands.flatMap(({ sql }) => splitFixtureCommand(sql)),
    r.log.map(({ sql }) => sql),
  );
  assert.deepEqual(
    commands.filter(({ sql }) => /^(DELETE|UPDATE|INSERT) /u.test(sql)).map(({ sql }) => sql),
    writes.map(({ sql }) => sql),
  );
  assert.ok(r.log.some(({ sql }) => sql.includes("sqlite_schema")));
  const finalWrite = r.log.findLastIndex(({ sql }) => /^(DELETE|UPDATE|INSERT) /u.test(sql));
  assert.ok(r.log.slice(finalWrite + 1).some(({ sql }) => sql.includes("sqlite_schema")));
  for (const entry of r.log) {
    assert.equal(entry.target.accountId, trust.account_id);
    assert.equal(entry.target.databaseId, trust.database_id);
  }
  for (const entry of calls.filter(({ kind }) => kind === "metadata")) {
    await assert.rejects(lstat(entry.config), { code: "ENOENT" });
  }
});

test("losing the fixed Account real ID after the first delete stops additional SQL writes", async (t) => {
  const r = await rig(t, true, "prod");
  const source = await extract(r, "binding-lost");
  const ref = "bound-lost";
  const { trust } = await mockApproval(r, source, ref);
  const calls = mockBoundTransport(r, trust, (rows) =>
    mutations(r).length
      ? [{ name: trust.database_name, uuid: "bbbbbbbb-1111-2222-3333-444444444444" }]
      : rows,
  );
  r.log.length = 0;
  await r.cli(prodRestore(source, ref), 1);
  assert.equal(mutations(r).length, 1);
  assert.ok(mutations(r)[0].sql.startsWith("DELETE"));
  assert.equal(calls.at(-1).kind, "metadata");
  assert.match(r.err.at(-1), /発行を試みた文数 1/);
  assert.match(r.err.at(-1), /APP_DB 実 ID/);
  assert.ok(await lstat(holdPath(r)));
  assert.ok(
    !(await readdir(path.join(r.dir, "prod"))).some((n) => n.startsWith(".restore-terminal-")),
  );
});

test("Wrangler child preserves JSON stdout and does not expose stderr", async (t) => {
  const dir = await mkdtemp(path.join(process.env.T29_TEST_TMP ?? tmpdir(), "t29-json-child-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const command = path.join(dir, "npx");
  // PATH has no fallback. Mimic the pinned Wrangler's log-level behaviour;
  // use a malformed DDL response to prove the preceding reads were parsed.
  const stub = [
    "#!" + process.execPath,
    'process.stderr.write("t29-fixture-private-stderr\\n");',
    'if (process.env.T29_FIXTURE_PRIVATE || process.env.WRANGLER_SEND_METRICS !== "false") process.exit(2);',
    'const args = process.argv.slice(2), idx = args.indexOf("--command");',
    'if (args[2] !== "d1" || args[3] !== "execute" || !args.includes("--json") || idx < 0) process.exit(3);',
    'if (["none", "error", "warn"].includes(process.env.WRANGLER_LOG)) process.exit(0);',
    'const result = args[idx + 1].split("\\n").map((sql) => {',
    "let rows;",
    "if (sql.includes('FROM \"d1_migrations\"')) rows = " +
      JSON.stringify(MIGRATIONS.map((name) => ({ name }))) +
      ";",
    'else if (sql.includes("FROM sqlite_schema")) rows = [{ unexpected: true }];',
    "else process.exit(4);",
    "return { success: true, results: rows };",
    "});",
    "process.stdout.write(JSON.stringify(result));",
  ].join("\n");
  await writeFile(command, stub + "\n", { flag: "wx", mode: 0o700 });
  const cli = fileURLToPath(new URL("./d1-backup.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [cli, "extract", "--env", "staging", "--store", dir], {
    env: { PATH: dir, HOME: dir, TMPDIR: dir, WRANGLER_LOG: "none", T29_FIXTURE_PRIVATE: "marker" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 1); // intentionally invalid DDL stops the CLI before scan/publish
  assert.doesNotMatch(res.stdout + res.stderr, /t29-fixture-private-stderr/);
  assert.match(res.stderr, /DB の DDL 応答形式が不明/);
});

const incompleteGen = (r, label) => path.join(r.dir, r.env, "backup-20261220T000000000Z-" + label);
// Settlement after a failed extract (design.md section 4.3.4-2, broad
// scope) removes the generation's artifacts. Tests of the upload command's
// own state machine need a generation in the state a process stopped
// before settlement would leave behind: capture the exact published bytes
// during the failing extract and write them back afterwards.
function capturePublished(r) {
  const copies = new Map();
  const orig = r.deps.publishFile;
  r.deps.publishFile = async (target, data) => {
    copies.set(path.basename(target), Buffer.from(data));
    if (orig) return orig(target, data);
    await writeFile(target, data, { mode: 0o600 });
    await fs.chmod(target, 0o600);
  };
  return copies;
}
async function restorePublished(gen, copies) {
  for (const [name, data] of copies) {
    const target = path.join(gen, name);
    await writeFile(target, data, { mode: 0o600 });
    await fs.chmod(target, 0o600);
  }
}
test("Drive: marker lives through final remote list; only then is the generation saved", async (t) => {
  const r = await rig(t);
  const gen = incompleteGen(r, "ok"),
    mark = path.join(gen, ".incomplete");
  r.drive.inspect = async (cmd, a) => {
    assert.ok((await lstat(mark)).isFile());
    if (cmd === "create") {
      const state = JSON.parse(await readFile(mark, "utf8"));
      assert.equal(state.folder, null);
      assert.ok(state.owner);
      assert.equal(JSON.parse(a[a.indexOf("--json") + 1]).description, state.owner);
    }
    if (cmd === "upload") {
      const state = JSON.parse(await readFile(mark, "utf8"));
      assert.equal(state.folder, a[4]);
      assert.equal(state.files[a[6]].status, "pending");
      assert.equal(state.files[a[6]].size, (await lstat(a[2])).size);
    }
  };
  const x = await extract(r, "ok");
  assert.equal(x.storage_status, "保存完了");
  assert.deepEqual(r.drive.log, [
    "get",
    "list",
    "create",
    "get",
    "list",
    "upload",
    "upload",
    "list",
  ]);
  assert.equal(x.backup, gen);
  await assert.rejects(lstat(mark), { code: "ENOENT" });
});
for (const scenario of ["missing", "trashed", "size", "partial"])
  test("Drive fail closed: " + scenario, async (t) => {
    const r = await rig(t);
    r.drive.scenario = scenario;
    const gen = incompleteGen(r, scenario);
    await r.cli(["extract", "--env", "staging", "--label", scenario], 1);
    assert.match(r.err.at(-1), /未完了/);
    assert.doesNotMatch(r.err.at(-1), /PRIVATE_CHILD_STDERR/);
    // Section 4.3.4-2 (broad scope): a failure at the Drive stage removes
    // the generation's artifacts; marker and failure record remain.
    for (const n of ["manifest.json", "data.sql"])
      await assert.rejects(lstat(path.join(gen, n)), { code: "ENOENT" });
    for (const n of [".incomplete", ".failure.json"])
      assert.ok((await lstat(path.join(gen, n))).isFile());
    if (["missing", "trashed"].includes(scenario)) assert.deepEqual(r.drive.log, ["get"]);
    await r.cli(["verify", "--backup", gen], 1);
    const before = r.log.length;
    await r.cli(["restore", "--env", "staging", "--backup", gen], 1);
    assert.equal(r.log.length, before);
  });
test("upload: resume partial generation, verify both, refuse second upload without remote calls", async (t) => {
  // Only data.sql reached Drive. The manifest was never submitted.
  const r = await rig(t);
  const copies = capturePublished(r);
  r.drive.scenario = "lost-data";
  const gen = incompleteGen(r, "retry");
  await r.cli(["extract", "--env", "staging", "--label", "retry"], 1);
  await restorePublished(gen, copies);
  r.drive.log.length = 0;
  r.drive.scenario = null;
  const x = await r.cli(["upload", "--backup", gen]);
  assert.equal(x.storage_status, "保存完了");
  assert.deepEqual(r.drive.log, ["get", "list", "get", "list", "upload", "list"]);
  assert.deepEqual(r.drive.writes, ["create", "data.sql", "manifest.json"]);
  await r.cli(["verify", "--backup", gen]);
  r.drive.log.length = 0;
  await r.cli(["upload", "--backup", gen], 1);
  assert.deepEqual(r.drive.log, []);
});
for (const scenario of ["lost-create", "bad-create", "lost-data"]) {
  test("upload: delayed visibility after " + scenario + " never repeats a write", async (t) => {
    const r = await rig(t),
      gen = incompleteGen(r, scenario);
    const copies = capturePublished(r);
    const mark = path.join(gen, ".incomplete"),
      resume = ["upload", "--backup", gen];
    const data = scenario === "lost-data";
    const sent = data ? ["create", "data.sql"] : ["create"];
    r.drive.scenario = scenario;
    await r.cli(["extract", "--env", r.env, "--label", scenario], 1);
    await restorePublished(gen, copies);
    const before = await readFile(mark, "utf8"),
      state = JSON.parse(before);
    const folder = r.drive.folders.get("fold_1");
    assert.equal(folder.description, state.owner);
    assert.equal(state.folder, data ? "fold_1" : null);
    assert.equal(state.files["data.sql"].status, data ? "pending" : "new");
    assert.equal(state.files["manifest.json"].status, "new");
    assert.deepEqual(
      folder.files.map((x) => x.name),
      sent.slice(1),
    );
    assert.deepEqual(r.drive.writes, sent);
    assert.doesNotMatch(r.err.at(-1) + before, /PRIVATE_CHILD_STDERR/);

    r.drive.scenario = data ? "hide-data" : "hide-folder";
    r.drive.log.length = 0;
    await r.cli(resume, 1);
    assert.deepEqual(r.drive.log, data ? ["get", "list", "get", "list"] : ["get", "list"]);
    assert.match(r.err.at(-1), /再送しません。手動照合/);
    assert.equal(await readFile(mark, "utf8"), before);
    assert.deepEqual(r.drive.writes, sent);

    r.drive.scenario = null;
    assert.equal((await r.cli(resume)).storage_status, "保存完了");
    assert.deepEqual(r.drive.writes, ["create", "data.sql", "manifest.json"]);
    await assert.rejects(lstat(mark), { code: "ENOENT" });
  });
}

test("upload: a submitted but absent manifest stays pending on repeated resumes", async (t) => {
  const r = await rig(t),
    gen = incompleteGen(r, "pending");
  const copies = capturePublished(r);
  r.drive.scenario = "partial";
  await r.cli(["extract", "--env", r.env, "--label", "pending"], 1);
  await restorePublished(gen, copies);
  r.drive.scenario = null;
  for (let i = 0; i < 2; i++) {
    await r.cli(["upload", "--backup", gen], 1);
    assert.match(r.err.at(-1), /再送しません。手動照合/);
    const { files } = JSON.parse(await readFile(path.join(gen, ".incomplete"), "utf8"));
    assert.deepEqual(files["data.sql"], {
      status: "confirmed",
      id: "file_data",
      size: (await lstat(sqlPath(gen))).size,
    });
    assert.equal(files["manifest.json"].status, "pending");
    assert.deepEqual(r.drive.writes, ["create", "data.sql", "manifest.json"]);
  }
});

for (const problem of ["absent", "different", "parent", "duplicate", "unreadable"]) {
  test(
    "upload: do not adopt a same-name folder with " + problem + " ownership evidence",
    async (t) => {
      const r = await rig(t),
        gen = incompleteGen(r, problem);
      const copies = capturePublished(r);
      r.drive.scenario = "lost-create";
      await r.cli(["extract", "--env", r.env, "--label", problem], 1);
      await restorePublished(gen, copies);
      const mark = path.join(gen, ".incomplete"),
        before = await readFile(mark, "utf8");
      const folder = r.drive.folders.get("fold_1");
      if (problem === "absent") delete folder.description;
      if (problem === "different") folder.description = "other-owner";
      if (problem === "parent") folder.parents = ["elsewhere"];
      if (problem === "duplicate") r.drive.folders.set("fold_2", { ...folder });
      r.drive.scenario = problem;
      await r.cli(["upload", "--backup", gen], 1);
      assert.match(r.err.at(-1), /未完了.*手動照合/);
      assert.doesNotMatch(r.err.at(-1), /PRIVATE_CHILD_STDERR/);
      assert.deepEqual(r.drive.writes, ["create"]);
      assert.equal(await readFile(mark, "utf8"), before);
    },
  );
}

test("upload: a v1 marker cannot establish ownership or prior submissions", async (t) => {
  const r = await rig(t),
    gen = incompleteGen(r, "legacy");
  const copies = capturePublished(r);
  r.drive.scenario = "missing";
  await r.cli(["extract", "--env", r.env, "--label", "legacy"], 1);
  await restorePublished(gen, copies);
  const mark = path.join(gen, ".incomplete");
  const legacy = canonical({
    v: 1,
    manifest: checksum(await readFile(manifestPath(gen))),
    folder: null,
  });
  await writeFile(mark, legacy);
  r.drive.scenario = null;
  r.drive.log.length = 0;
  await r.cli(["upload", "--backup", gen], 1);
  assert.match(r.err.at(-1), /手動照合/);
  assert.deepEqual(r.drive.log, []);
  assert.equal(await readFile(mark, "utf8"), legacy);
});

test("upload: modified incomplete generation fails local verification before any Drive command", async (t) => {
  const r = await rig(t);
  const copies = capturePublished(r);
  r.drive.scenario = "missing";
  const gen = incompleteGen(r, "bad");
  await r.cli(["extract", "--env", "staging", "--label", "bad"], 1);
  await restorePublished(gen, copies);
  await fs.appendFile(path.join(gen, "data.sql"), "x");
  r.drive.log.length = 0;
  await r.cli(["upload", "--backup", gen], 1);
  assert.deepEqual(r.drive.log, []);
  assert.ok((await lstat(path.join(gen, ".incomplete"))).isFile());
});

test("scope: canon is app 0001–0008 plus 0011–0022 with fourteen appended tables", () => {
  assert.equal(ALLOWLIST_VERSION, "app-0001-0022.t29.v7");
  assert.deepEqual(MIGRATIONS, [
    "0001_phase1_initial.sql",
    "0002_task_organization.sql",
    "0003_document_base_revision.sql",
    "0004_runner_heartbeats.sql",
    "0005_member_icon_preset.sql",
    "0006_sync_read_indexes.sql",
    "0007_loop_lessons.sql",
    "0008_mcp_connections.sql",
    "0011_lesson_proposer_type.sql",
    "0012_lesson_approval_receipts.sql",
    "0013_lesson_revision_receipts.sql",
    "0014_job_adapter_observability.sql",
    "0015_thinking_display.sql",
    "0016_member_theme_color.sql",
    "0017_mcp_actor_qualification.sql",
    "0018_ai_jobs_claim_request_hash.sql",
    "0019_ai_jobs_started_attempt_generation.sql",
    "0020_mcp_result_assertions.sql",
    "0021_mcp_claim_requests.sql",
    "0022_job_failure_diagnostic.sql",
  ]);
  assert.deepEqual(TABLE_NAMES.slice(19), [
    "memories_and_rules",
    "lesson_sources",
    "lesson_claim_selections",
    "lesson_references",
    "lesson_outcomes",
    "lesson_check_pending",
    "mcp_connections",
    "mcp_connection_project_grants",
    "lesson_approval_receipts",
    "lesson_revision_receipts",
    "message_public_steps",
    "job_live_progress",
    "mcp_result_assertions",
    "mcp_claim_requests",
  ]);
  assert.equal(TABLES.ai_members.columns.at(-1), "theme_color");
  assert.equal(TABLES.ai_members.types.theme_color, "TEXT");
  assert.ok(!TABLES.ai_members.notNull.includes("theme_color"));
  assert.deepEqual(TABLES.ai_members.redact, []);
  // All tables appended since 0007 carry no nullified identifier columns.
  for (const t of TABLE_NAMES.slice(19)) assert.deepEqual(TABLES[t].redact, []);
  assert.deepEqual(TABLES.lesson_approval_receipts.pk, ["lesson_id"]);
  assert.deepEqual(TABLES.lesson_approval_receipts.unique, []);
  assert.deepEqual(TABLES.lesson_approval_receipts.foreign, [
    ["lesson_id", "memories_and_rules", "id", "NO ACTION"],
    ["app_user_id", "app_users", "id", "NO ACTION"],
  ]);
  assert.deepEqual(TABLES.lesson_revision_receipts.pk, ["original_id", "input_fingerprint"]);
  assert.deepEqual(TABLES.lesson_revision_receipts.unique, [["successor_id"]]);
  assert.deepEqual(TABLES.lesson_revision_receipts.foreign, [
    ["original_id", "memories_and_rules", "id", "NO ACTION"],
    ["successor_id", "memories_and_rules", "id", "NO ACTION"],
  ]);
  assert.deepEqual(TABLES.lesson_approval_receipts.partialUnique, []);
  assert.deepEqual(TABLES.lesson_revision_receipts.partialUnique, []);
  assert.deepEqual(TABLES.message_public_steps.columns, ["message_id", "steps_json", "created_at"]);
  assert.deepEqual(TABLES.message_public_steps.notNull, ["steps_json", "created_at"]);
  assert.deepEqual(TABLES.message_public_steps.pk, ["message_id"]);
  assert.deepEqual(TABLES.message_public_steps.unique, []);
  assert.deepEqual(TABLES.message_public_steps.partialUnique, []);
  assert.deepEqual(TABLES.message_public_steps.foreign, [
    ["message_id", "messages", "id", "CASCADE"],
  ]);
  assert.deepEqual(TABLES.job_live_progress.columns, [
    "job_id",
    "attempt_generation",
    "accepted_seq",
    "kind",
    "phase",
    "live_text",
    "updated_at",
  ]);
  assert.deepEqual(TABLES.job_live_progress.types, {
    job_id: "TEXT",
    attempt_generation: "INTEGER",
    accepted_seq: "INTEGER",
    kind: "TEXT",
    phase: "TEXT",
    live_text: "TEXT",
    updated_at: "TEXT",
  });
  assert.deepEqual(TABLES.job_live_progress.notNull, [
    "attempt_generation",
    "accepted_seq",
    "kind",
    "updated_at",
  ]);
  assert.deepEqual(TABLES.job_live_progress.pk, ["job_id"]);
  assert.deepEqual(TABLES.job_live_progress.unique, []);
  assert.deepEqual(TABLES.job_live_progress.partialUnique, []);
  assert.deepEqual(TABLES.job_live_progress.foreign, []);
  assert.deepEqual(TABLES.mcp_connections.redact, []);
  assert.deepEqual(TABLES.mcp_connections.partialUnique, []);
  assert.deepEqual(TABLES.mcp_connection_project_grants.partialUnique, []);
  assert.deepEqual(TABLES.mcp_connection_project_grants.unique, [["connection_id", "project_id"]]);
  assert.deepEqual(TABLES.lesson_references.partialUnique, [
    [
      "idx_lesson_references_job_unique",
      ["lesson_id", "job_id", "attempt_generation", "reference_kind"],
    ],
    [
      "idx_lesson_references_consultation_unique",
      ["lesson_id", "conversation_id", "read_event_id"],
    ],
  ]);
  for (const t of TABLE_NAMES.slice(0, 19)) assert.deepEqual(TABLES[t].partialUnique, []);
  // Only memories_and_rules.replaced_by_id inserts intact, in dependency order:
  // its status CHECK forbids the null-then-relink deferral for that column.
  assert.deepEqual(TABLES.memories_and_rules.orderedSelfRefs, ["replaced_by_id"]);
  for (const t of TABLE_NAMES.filter((n) => n !== "memories_and_rules"))
    assert.deepEqual(TABLES[t].orderedSelfRefs, [], t);
});

test("extract and verify: 0007 lesson rows round trip without nullification", async (t) => {
  const r = await rig(t);
  put(r.db, "memories_and_rules", {
    id: "les1",
    status: "draft",
    revision: 1,
    proposed_by_member_id: "m",
    title: "fixture-lesson",
  });
  put(r.db, "lesson_sources", { lesson_id: "les1", source_kind: "document", source_id: "d1" });
  put(r.db, "lesson_claim_selections", {
    id: "lcs1",
    lesson_id: "les1",
    lesson_revision: 1,
    job_id: "job",
    attempt_generation: 0,
    decision: "selected",
    selection_reason: "fixture-reason",
  });
  put(r.db, "lesson_references", {
    id: "lref1",
    lesson_id: "les1",
    lesson_revision: 1,
    reference_kind: "auto_presented",
    job_id: "job",
    attempt_generation: 0,
    reader_type: "ai_member",
    reader_id: "m",
  });
  put(r.db, "lesson_outcomes", {
    id: "lo1",
    lesson_id: "les1",
    lesson_revision: 1,
    job_id: "job",
    attempt_generation: 0,
    usage_status: "used",
  });
  put(r.db, "lesson_check_pending", {
    id: "lcp1",
    lesson_id: "les1",
    source_kind: "document",
    source_id: "d1",
    drift_kind: "update",
  });
  const x = await extract(r);
  const v = await verifyBackup(x.backup);
  // This 0007 fixture seeds only the six lesson tables; the 0008 tables are
  // covered by their own round-trip test below.
  const lessonTables = [
    "memories_and_rules",
    "lesson_sources",
    "lesson_claim_selections",
    "lesson_references",
    "lesson_outcomes",
    "lesson_check_pending",
  ];
  for (const name of lessonTables) assert.equal(v.rows[name].length, 1, name);
  const titleAt = TABLES.memories_and_rules.columns.indexOf("title");
  assert.equal(v.rows.memories_and_rules[0][titleAt], "fixture-lesson");
  const counts = Object.fromEntries(v.manifest.tables.map((e) => [e.name, e.rows]));
  for (const name of lessonTables) assert.equal(counts[name], 1, name);
});

test("extract and verify: 0011–0014 preserve authorship, both receipts, and job observations", async (t) => {
  const r = await rig(t);
  const old = "fixture-v4-old",
    next = "fixture-v4-new",
    fp = "fixture-fingerprint";
  const at = "2026-12-24T00:00:00.000Z";
  put(r.db, "memories_and_rules", {
    id: old,
    status: "draft",
    revision: 1,
    proposed_by_type: "user",
    proposed_by_id: "u",
  });
  put(r.db, "memories_and_rules", {
    id: next,
    status: "draft",
    revision: 1,
    proposed_by_member_id: "m",
    proposed_by_type: "ai_member",
    proposed_by_id: "m",
  });
  put(r.db, "lesson_approval_receipts", {
    lesson_id: old,
    app_user_id: "u",
    member_id: "m",
    created_at: at,
  });
  put(r.db, "lesson_revision_receipts", {
    original_id: old,
    input_fingerprint: fp,
    successor_id: next,
  });
  r.db
    .prepare(
      "UPDATE ai_jobs SET adapter_start_form=?, adapter_start_reason=?, usage_cached_tokens=? WHERE id=?",
    )
    .run("fixture-form", "fixture-reason", 37, "job");
  const v = await verifyBackup((await extract(r)).backup);
  const counts = Object.fromEntries(v.manifest.tables.map((e) => [e.name, e.rows]));
  assert.equal(counts.lesson_approval_receipts, 1);
  assert.equal(counts.lesson_revision_receipts, 1);
  assert.deepEqual(v.rows.lesson_approval_receipts, [[old, "u", "m", at]]);
  assert.deepEqual(v.rows.lesson_revision_receipts, [[old, fp, next]]);
  function values(table, id, ...wanted) {
    const cols = TABLES[table].columns;
    const row = v.rows[table].find((r) => r[cols.indexOf("id")] === id);
    assert.ok(row, `missing ${table}/${id}`);
    return wanted.map((c) => row[cols.indexOf(c)]);
  }
  assert.deepEqual(values("memories_and_rules", old, "proposed_by_type", "proposed_by_id"), [
    "user",
    "u",
  ]);
  assert.deepEqual(values("memories_and_rules", next, "proposed_by_type", "proposed_by_id"), [
    "ai_member",
    "m",
  ]);
  const obs = ["adapter_start_form", "adapter_start_reason", "usage_cached_tokens"];
  assert.deepEqual(values("ai_jobs", "job", ...obs), ["fixture-form", "fixture-reason", 37]);
  assert.deepEqual(values("ai_jobs", "job2", ...obs), [null, null, null]);
});

test("extract and verify: 0015 thinking display rows round trip intact", async (t) => {
  const r = await rig(t);
  const at = "2026-12-24T00:00:00.000Z";
  const steps = JSON.stringify([{ text: "fixture-step" }, { text: "fixture-step-2" }]);
  put(r.db, "message_public_steps", { message_id: "msg", steps_json: steps, created_at: at });
  put(r.db, "job_live_progress", {
    job_id: "job",
    attempt_generation: 2,
    accepted_seq: 7,
    kind: "fixture-kind",
    phase: "fixture-phase",
    live_text: "fixture-live",
    updated_at: at,
  });
  put(r.db, "job_live_progress", {
    job_id: "job2",
    attempt_generation: 0,
    accepted_seq: 1,
    kind: "fixture-kind",
  });
  const v = await verifyBackup((await extract(r)).backup);
  const counts = Object.fromEntries(v.manifest.tables.map((e) => [e.name, e.rows]));
  assert.equal(counts.message_public_steps, 1);
  assert.equal(counts.job_live_progress, 2);
  // No nullification applies to the 0015 tables: values round trip as stored,
  // including the nullable phase / live_text staying NULL.
  assert.deepEqual(v.rows.message_public_steps, [["msg", steps, at]]);
  assert.deepEqual(v.rows.job_live_progress, [
    ["job", 2, 7, "fixture-kind", "fixture-phase", "fixture-live", at],
    ["job2", 0, 1, "fixture-kind", null, null, "fixture"],
  ]);
});

test("extract and verify: 0016 member theme color (TEXT and NULL) round trip intact", async (t) => {
  const r = await rig(t);
  const color = "blue";
  put(r.db, "ai_members", { id: "m-theme", provider_id: "p", theme_color: color });
  const v = await verifyBackup((await extract(r)).backup);
  const counts = Object.fromEntries(v.manifest.tables.map((e) => [e.name, e.rows]));
  assert.equal(counts.ai_members, 2);
  const idColumn = TABLES.ai_members.columns.indexOf("id");
  const colorColumn = TABLES.ai_members.columns.indexOf("theme_color");
  const byId = Object.fromEntries(
    v.rows.ai_members.map((row) => [row[idColumn], row[colorColumn]]),
  );
  assert.deepEqual(byId, { m: null, "m-theme": color });
});

test("extract and verify: 0008 mcp rows round trip with secret hashes intact", async (t) => {
  const r = await rig(t);
  const current = "a".repeat(64);
  const next = "b".repeat(64);
  const at = "2026-12-23T00:00:00.000Z";
  put(r.db, "mcp_connections", {
    id: "mc1",
    display_name: "fixture-viewer",
    member_id: "m",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: current,
    secret_hash_next: next,
    created_at: at,
    updated_at: at,
  });
  put(r.db, "mcp_connection_project_grants", {
    id: "mg1",
    connection_id: "mc1",
    project_id: "proj",
    is_active: 1,
    created_at: at,
    updated_at: at,
  });
  const x = await extract(r);
  const v = await verifyBackup(x.backup);
  const counts = Object.fromEntries(v.manifest.tables.map((e) => [e.name, e.rows]));
  for (const name of ["mcp_connections", "mcp_connection_project_grants"]) {
    assert.equal(v.rows[name].length, 1, name);
    assert.equal(counts[name], 1, name);
  }
  const columns = TABLES.mcp_connections.columns;
  assert.equal(v.rows.mcp_connections[0][columns.indexOf("secret_hash_current")], current);
  assert.equal(v.rows.mcp_connections[0][columns.indexOf("secret_hash_next")], next);
  const grant = TABLES.mcp_connection_project_grants.columns;
  assert.equal(v.rows.mcp_connection_project_grants[0][grant.indexOf("connection_id")], "mc1");
  assert.equal(v.rows.mcp_connection_project_grants[0][grant.indexOf("project_id")], "proj");
});

// Independent statement contract for the fixture; not proof of real D1 compatibility.
const historyRead = 'SELECT "name" FROM "d1_migrations" ORDER BY "id";';
const ddlRead =
  "SELECT name, type, tbl_name, sql FROM sqlite_schema WHERE type IN ('table', 'index', 'trigger', 'view');";
const probeSql =
  /^PRAGMA (table_xinfo|index_list|index_info|foreign_key_list)\("[A-Za-z_][A-Za-z_0-9]*"\);$/;

function inspectKind(sql) {
  if (sql === historyRead) return "history";
  if (sql === ddlRead) return "ddl";
  const match = probeSql.exec(sql);
  return match && match[0] === sql ? match[1] : null;
}

// Only the fixtures' explicitly batched read commands use this separator.
function splitFixtureCommand(command) {
  return /^(?:SELECT|PRAGMA) /u.test(command) ? command.split("\n") : [command];
}

function expectedInspection(db) {
  const ordered = [historyRead, ddlRead];
  for (const table of TABLE_NAMES) {
    const xinfo = "PRAGMA table_xinfo(" + q(table) + ");";
    const list = "PRAGMA index_list(" + q(table) + ");";
    ordered.push(xinfo, ddlRead, list, ddlRead);
    for (const index of db.prepare(list).all()) {
      if (index.unique === 1) ordered.push("PRAGMA index_info(" + q(index.name) + ");", ddlRead);
    }
    ordered.push("PRAGMA foreign_key_list(" + q(table) + ");", ddlRead);
  }
  ordered.push(ddlRead, historyRead);
  return ordered;
}

test("batch: real transport receives exact pinned reads; row sets stay ordered", async () => {
  const calls = [];
  const deps = {
    invokeWrangler: async (args) => {
      calls.push(args.slice(-2));
      return [
        { success: true, results: [{ n: 12 }] },
        { success: true, results: [{ n: 34 }] },
      ];
    },
  };
  const rows = await queryReadBatch("staging", [historyRead, ddlRead], deps);
  assert.deepEqual(rows, [[{ n: 12 }], [{ n: 34 }]]);
  assert.deepEqual(calls, [["--command", [historyRead, ddlRead].join("\n")]]);
});

test("batch: incomplete, surplus or unsuccessful results reject the whole response", async () => {
  const ok = { success: true, results: [] };
  for (const response of [
    [],
    [ok],
    [ok, ok, ok],
    [ok, { success: false, results: [] }],
    [ok, { success: true }],
    [ok, { success: true, results: [], error: "fixture-private" }],
    [ok, { success: true, results: [], error: null }],
  ]) {
    const deps = { invokeWrangler: async () => response };
    await assert.rejects(queryReadBatch("staging", [ddlRead, historyRead], deps), {
      message: "D1 束ねの正常応答を確認できません",
    });
  }
});

test("batch: reject empty, oversized and noncanonical input before any call", async () => {
  let calls = 0;
  const fail = () => {
    calls++;
    throw Error("fixture must never issue");
  };
  const deps = { invokeWrangler: fail };
  for (const sqls of [
    [],
    [ddlRead, "DELETE FROM fixture;"],
    ["UPDATE fixture SET n=1;", ddlRead],
    [historyRead, "INSERT INTO fixture VALUES (1);"],
    [historyRead + "\n" + ddlRead],
    ["PRAGMA user_version=9;"],
    ["SELECT * FROM fixture;"],
    Array(Math.ceil((80 * 1024) / ddlRead.length)).fill(ddlRead),
  ]) {
    await assert.rejects(queryReadBatch("staging", sqls, deps, null, fail), /束ね/);
  }
  assert.equal(calls, 0);
});

test("batch: targeted mock checks identity and beforeIssue once, rejects partial results", async () => {
  const target = {
    databaseName: APP_DATABASES.prod,
    accountId: "a".repeat(32),
    databaseId: "aaaaaaaa-1111-2222-3333-444444444444",
  };
  const seen = [];
  const deps = {
    resolveIdentity: (db, bound) => {
      assert.equal(bound, target);
      seen.push("list");
      return [{ name: db, uuid: bound.databaseId, account_id: bound.accountId }];
    },
    execute: async (_db, sql, bound) => {
      assert.equal(bound, target);
      seen.push(sql);
      return [{ success: sql !== ddlRead, results: [] }];
    },
  };
  await assert.rejects(
    queryReadBatch("prod", [historyRead, ddlRead, historyRead], deps, target, () => {
      seen.push("beforeIssue");
    }),
    /束ねの正常応答/,
  );
  assert.deepEqual(seen, ["list", "beforeIssue", historyRead, ddlRead]);
});

test("schema: joined commands match the legacy probe order and data scan boundaries", async (t) => {
  const r = await rig(t, false);
  const expected = expectedInspection(r.db);
  const execute = r.deps.execute;
  delete r.deps.execute;
  delete r.deps.resolveIdentity;
  const groups = [];
  r.deps.invokeWrangler = async (args) => {
    assert.equal(args.at(-2), "--command");
    const group = args.at(-1).split("\n");
    groups.push(group);
    const response = [];
    for (const sql of group) response.push(...(await execute(APP_DATABASES.staging, sql)));
    return response;
  };
  assert.equal((await extract(r)).storage_status, "保存完了");
  const schemaCalls = 2 + 2 * TABLE_NAMES.length;
  assert.deepEqual(groups.slice(0, schemaCalls).flat(), expected);
  assert.ok(expected.every((sql) => inspectKind(sql) !== null));
  const scan = [];
  for (const t of CONTENT_TABLE_NAMES) {
    const count = "SELECT COUNT(*) AS n FROM " + q(t) + ";";
    scan.push([count, selectPage(t, 0)], [count]);
  }
  assert.deepEqual(groups.slice(schemaCalls), [...scan, [historyRead]]);
});

test("schema: only pinned read shapes precede the first table scan", async (t) => {
  const r = await rig(t, false);
  assert.equal((await extract(r)).storage_status, "保存完了");
  const sql = r.log.map((entry) => entry.sql);
  const scan = sql.indexOf('SELECT COUNT(*) AS n FROM "' + TABLE_NAMES[0] + '";');
  assert.ok(scan > 0, "first data read not found");
  const prefix = sql.slice(0, scan);
  assert.deepEqual(prefix, expectedInspection(r.db));
  assert.equal(prefix[0], historyRead);
  assert.equal(prefix.at(-1), historyRead);
  const kinds = new Set();
  for (const statement of prefix) {
    const kind = inspectKind(statement);
    assert.notEqual(kind, null, statement);
    kinds.add(kind);
  }
  assert.deepEqual(
    kinds,
    new Set(["history", "ddl", "table_xinfo", "index_list", "index_info", "foreign_key_list"]),
  );
  for (const rejected of [
    "PRAGMA schema_version;",
    "PRAGMA user_version;",
    "SELECT * FROM pragma_table_info('x');",
    "UPDATE fixture SET n=1;",
    "PRAGMA foreign_keys=ON;",
  ]) {
    assert.equal(inspectKind(rejected), null, rejected);
  }
});

// Same names as the v7 canon; the fixture moves 0008 to the end.
// MIGRATIONS includes 0022, so the reordered ledger has all v7 names exactly once.
const reorderedHistory = [...MIGRATIONS.slice(0, 7), ...MIGRATIONS.slice(8), MIGRATIONS[7]];
function setFixtureHistory(db, names) {
  // Only the in-memory fixture ledger changes; keep its final application DDL intact.
  db.exec("DELETE FROM d1_migrations");
  const insert = db.prepare("INSERT INTO d1_migrations(name) VALUES (?)");
  for (const name of names) insert.run(name);
}

test("schema: reordered v7 ledger extracts a canonical manifest and verifies", async (t) => {
  const r = await rig(t, false);
  setFixtureHistory(r.db, reorderedHistory);
  assert.notDeepEqual(reorderedHistory, MIGRATIONS);
  const x = await extract(r, "reordered");
  assert.equal(x.storage_status, "保存完了");
  const manifest = JSON.parse(await readFile(manifestPath(x.backup), "utf8"));
  assert.deepEqual(manifest.schema_version, MIGRATIONS);
  assert.equal((await r.cli(["verify", "--backup", x.backup])).ok, true);
  assert.deepEqual(mutations(r), []);
});

for (const [label, names] of [
  ["reordered-missing", reorderedHistory.slice(1)],
  ["reordered-extra", [...reorderedHistory, "9999_fixture_unknown.sql"]],
  ["reordered-duplicate", [reorderedHistory[1], ...reorderedHistory.slice(1)]],
]) {
  test("schema: reject invalid v7 ledger: " + label, async (t) => {
    const r = await rig(t, false);
    setFixtureHistory(r.db, names);
    await r.cli(["extract", "--env", r.env, "--label", label], 1);
    const gen = incompleteGen(r, label);
    const prefix =
      "extract schema 失敗・未完了／完了未確認（新規世代 " + path.basename(gen) + "）: ";
    assert.deepEqual(r.err, [
      prefix + "マイグレーションは固定 app 0001〜0008＋0011〜0022 と一致しません",
    ]);
    assert.deepEqual(await readdir(gen), [".incomplete"]);
    assert.deepEqual(mutations(r), []);
    assert.deepEqual(r.drive.log, []);
  });
}

// Contract (ii) at queryReadBatch: issue the entire first group, but never
// interpret a partial group or allow a subsequent command/publication.
for (const [label, missingDdl, reason] of [
  ["history-mismatch", false, "マイグレーションは固定 app 0001〜0008＋0011〜0022 と一致しません"],
  ["history-mismatch-no-ddl", true, "D1 束ねの正常応答を確認できません"],
]) {
  test("schema: first batch contract (ii): " + label, async (t) => {
    const r = await rig(t, false);
    const issued = [];
    const history = {
      success: true,
      results: [...MIGRATIONS, "fixture-extra"].map((name) => ({ name })),
    };
    const ddl = { success: true, results: r.db.prepare(ddlRead).all() };
    delete r.deps.execute;
    delete r.deps.resolveIdentity;
    r.deps.invokeWrangler = async (args) => {
      issued.push(args);
      return missingDdl ? [history] : [history, ddl];
    };

    await r.cli(["extract", "--env", "staging", "--label", label], 1);
    assert.deepEqual(issued, [
      [
        "-y",
        "wrangler@4.171.1",
        "d1",
        "execute",
        APP_DATABASES.staging,
        "--remote",
        "--json",
        "--command",
        historyRead + "\n" + ddlRead,
      ],
    ]);
    const gen = incompleteGen(r, label);
    const prefix =
      "extract schema 失敗・未完了／完了未確認（新規世代 " + path.basename(gen) + "）: ";
    assert.deepEqual(r.err, [prefix + reason]);
    assert.deepEqual(await readdir(gen), [".incomplete"]);
    assert.deepEqual(r.drive.log, []);
  });
}

for (const mode of ["changed", "unreadable"]) {
  test("schema: final history " + mode + " prevents publication", async (t) => {
    const r = await rig(t, false);
    const previous = await extract(r, "baseline");
    const oldManifest = await readFile(manifestPath(previous.backup));
    const oldSql = await readFile(sqlPath(previous.backup));
    const driveCalls = r.drive.log.length;
    let reads = 0;
    let lateProbe = false;
    const lastFkProbe = "PRAGMA foreign_key_list(" + q(TABLE_NAMES.at(-1)) + ");";
    r.hook((sql) => {
      if (sql === lastFkProbe) {
        lateProbe = true;
        if (mode === "changed") {
          r.db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run("fixture-extra");
        }
      }
      if (sql === historyRead) {
        reads++;
        if (mode === "unreadable" && reads === 2) throw Error("fixture read failure");
      }
    });
    await r.cli(["extract", "--env", r.env, "--label", mode], 1);
    assert.equal(lateProbe, true);
    assert.equal(reads, 2);
    assert.match(r.err.at(-1), /extract schema 失敗/);
    assert.match(r.err.at(-1), mode === "changed" ? /マイグレーション/ : /D1 の応答なし/);
    assert.deepEqual(await readdir(incompleteGen(r, mode)), [".incomplete"]);
    assert.equal(r.drive.log.length, driveCalls);
    assert.deepEqual(await readFile(manifestPath(previous.backup)), oldManifest);
    assert.deepEqual(await readFile(sqlPath(previous.backup)), oldSql);
    await assert.rejects(lstat(path.join(previous.backup, ".incomplete")), { code: "ENOENT" });
  });
}

test("schema: the three canonical 0011 triggers permit extract and verify", async (t) => {
  const r = await rig(t);
  const triggers = r.db
    .prepare("SELECT name, tbl_name FROM sqlite_schema WHERE type='trigger' ORDER BY name")
    .all()
    .map((row) => [row.name, row.tbl_name]);
  assert.deepEqual(triggers, [
    ["lesson_proposer_live_insert", "memories_and_rules"],
    ["lesson_proposer_normalize_insert", "memories_and_rules"],
    ["lesson_proposer_normalize_update", "memories_and_rules"],
  ]);
  const x = await extract(r, "canonical-triggers");
  assert.equal(x.storage_status, "保存完了");
  assert.equal((await r.cli(["verify", "--backup", x.backup])).ok, true);
});

for (const [label, ddl, reason] of [
  [
    "extra-trigger",
    "CREATE TRIGGER fixture_extra AFTER INSERT ON memories_and_rules BEGIN SELECT 1; END;",
    /想定外のビュー／トリガー。境界を確認できません/,
  ],
  [
    "metadata-trigger",
    "CREATE TRIGGER fixture_extra AFTER INSERT ON d1_migrations BEGIN SELECT 1; END;",
    /想定外のビュー／トリガー。境界を確認できません/,
  ],
  [
    "extra-view",
    "CREATE VIEW fixture_view AS SELECT id FROM memories_and_rules;",
    /想定外のビュー／トリガー。境界を確認できません/,
  ],
  [
    "modified-trigger",
    "DROP TRIGGER lesson_proposer_live_insert; CREATE TRIGGER lesson_proposer_live_insert BEFORE INSERT ON memories_and_rules BEGIN SELECT 1; END;",
    /想定外のビュー／トリガー。境界を確認できません/,
  ],
  ["missing-trigger", "DROP TRIGGER lesson_proposer_live_insert;", /固定APP DDLが不一致/],
]) {
  test(
    "schema: " + label + " refuses extraction, audit and restore before remote writes",
    async (t) => {
      const r = await rig(t);
      const source = await extract(r, "trigger-baseline");
      const driveCalls = r.drive.log.length;
      const oldManifest = await readFile(manifestPath(source.backup));
      const oldSql = await readFile(sqlPath(source.backup));
      r.db.exec(ddl);
      r.log.length = 0;
      await r.cli(["extract", "--env", r.env, "--label", label], 1);
      assert.match(r.err.at(-1), reason);
      assert.deepEqual(await readdir(incompleteGen(r, label)), [".incomplete"]);
      await r.cli(stagingAudit(source, "content"), 1);
      assert.match(r.err.at(-1), reason);
      await r.cli(stagingRestore(source), 1);
      assert.match(r.err.at(-1), reason);
      assert.equal(mutations(r).length, 0);
      assert.equal(r.drive.log.length, driveCalls);
      assert.deepEqual(await readFile(manifestPath(source.backup)), oldManifest);
      assert.deepEqual(await readFile(sqlPath(source.backup)), oldSql);
      await assert.rejects(lstat(path.join(source.backup, ".incomplete")), { code: "ENOENT" });
    },
  );
}

test("schema: loss of a canonical trigger during inspection prevents publication", async (t) => {
  const r = await rig(t);
  let changed = false;
  r.hook((sql) => {
    if (changed || sql !== 'PRAGMA table_xinfo("app_users");') return;
    changed = true;
    r.db.exec("DROP TRIGGER lesson_proposer_live_insert;");
  });
  await r.cli(["extract", "--env", r.env, "--label", "lost-trigger"], 1);
  assert.equal(changed, true);
  assert.match(r.err.at(-1), /固定APP DDLが照合中に変化/);
  assert.deepEqual(await readdir(incompleteGen(r, "lost-trigger")), [".incomplete"]);
  assert.deepEqual(r.drive.log, []);
  assert.equal(mutations(r).length, 0);
});

test("schema: dropping a declared partial unique index is rejected", async (t) => {
  const r = await rig(t);
  r.db.exec("DROP INDEX idx_lesson_references_job_unique");
  await r.cli(["extract", "--env", "staging", "--label", "auto"], 1);
  assert.match(r.err.at(-1), /固定APP DDLが不一致/);
});

test("schema: partial unique index swapped mid-inspection (same name, different WHERE) is rejected", async (t) => {
  const r = await rig(t);
  let swapped = false;
  r.hook((sql) => {
    if (swapped || !sql.startsWith('PRAGMA index_list("lesson_references")')) return;
    swapped = true;
    r.db.exec("DROP INDEX idx_lesson_references_job_unique");
    r.db.exec(
      "CREATE UNIQUE INDEX idx_lesson_references_job_unique ON lesson_references(lesson_id, job_id, attempt_generation, reference_kind) WHERE job_id IS NOT NULL",
    );
  });
  await r.cli(["extract", "--env", "staging", "--label", "auto"], 1);
  assert.match(r.err.at(-1), /固定APP DDLが照合中に変化/);
  assert.equal(mutations(r).length, 0);
});

test("schema: partial unique index swapped mid-inspection (different name) is rejected", async (t) => {
  const r = await rig(t);
  let swapped = false;
  r.hook((sql) => {
    if (swapped || !sql.startsWith('PRAGMA index_list("lesson_references")')) return;
    swapped = true;
    r.db.exec("DROP INDEX idx_lesson_references_job_unique");
    r.db.exec(
      "CREATE UNIQUE INDEX idx_lesson_references_job_unique_evil ON lesson_references(lesson_id, job_id, attempt_generation, reference_kind) WHERE job_id IS NOT NULL AND reference_kind != 'consultation_read'",
    );
  });
  await r.cli(["extract", "--env", "staging", "--label", "auto"], 1);
  assert.match(r.err.at(-1), /一意制約が相違|固定APP DDLが/);
  assert.equal(mutations(r).length, 0);
});

for (const [variant, replacement, predicate] of [
  ["same name, WHERE 0", "idx_lesson_references_job_unique", "0"],
  [
    "different name",
    "idx_lesson_references_job_unique_evil",
    "job_id IS NOT NULL AND reference_kind != 'consultation_read'",
  ],
]) {
  test(`schema: partial unique index swapped and restored mid-inspection (${variant}) is rejected`, async (t) => {
    const r = await rig(t);
    const original = r.db
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_lesson_references_job_unique'")
      .get().sql;
    let swapped = false;
    let restored = false;
    r.hook((sql) => {
      if (!swapped && sql.startsWith('PRAGMA index_list("lesson_references")')) {
        swapped = true;
        r.db.exec("DROP INDEX idx_lesson_references_job_unique");
        r.db.exec(
          `CREATE UNIQUE INDEX ${replacement} ON lesson_references(lesson_id, job_id, attempt_generation, reference_kind) WHERE ${predicate}`,
        );
      }
      if (swapped && !restored && sql.startsWith('PRAGMA foreign_key_list("lesson_references")')) {
        restored = true;
        r.db.exec("DROP INDEX " + replacement);
        r.db.exec(original);
      }
    });
    await r.cli(["extract", "--env", "staging", "--label", "auto"], 1);
    // The fingerprint check fires immediately after `index_list`, so the
    // restore hook never runs: the swap is caught while it is still live.
    assert.match(r.err.at(-1), /固定APP DDLが照合中に変化/);
    assert.equal(mutations(r).length, 0);
  });
}

test("restore: superseded lesson rows restore in dependency order", async (t) => {
  const r = await rig(t);
  // The shape reviseLesson leaves behind: the successor points back with
  // revised_from_id while the superseded original points at it with
  // replaced_by_id. Only replaced_by_id is CHECK-bound, so revised_from_id
  // still restores through null-then-relink.
  put(r.db, "memories_and_rules", { id: "zNew", status: "draft", title: "new", revision: 1 });
  put(r.db, "memories_and_rules", {
    id: "aOld",
    status: "superseded",
    title: "old",
    revision: 1,
    replaced_by_id: "zNew",
  });
  r.db.exec("UPDATE memories_and_rules SET revised_from_id='aOld' WHERE id='zNew'");
  put(r.db, "memories_and_rules", {
    id: "mMid",
    status: "superseded",
    title: "mid",
    revision: 1,
    replaced_by_id: "aOld",
  });
  put(r.db, "memories_and_rules", {
    id: "lesC",
    status: "draft",
    title: "rev",
    revision: 1,
    revised_from_id: "zNew",
  });
  const x = await extract(r, "lessons");
  r.db.exec("DELETE FROM memories_and_rules");
  const s = await r.cli([
    "restore",
    "--backup",
    x.backup,
    "--env",
    "staging",
    "--pre-backup-label",
    "preserve",
  ]);
  assert.equal(s.remote_audit_ok, true);
  const rows = r.db
    .prepare(
      "SELECT id, status, replaced_by_id, revised_from_id FROM memories_and_rules ORDER BY id",
    )
    .all();
  assert.deepEqual(
    rows.map((row) => [row.id, row.status, row.replaced_by_id, row.revised_from_id]),
    [
      ["aOld", "superseded", "zNew", null],
      ["lesC", "draft", null, "zNew"],
      ["mMid", "superseded", "aOld", null],
      ["zNew", "draft", null, "aOld"],
    ],
  );
});

test("plan: a self-reference cycle in a dependency-ordered table is refused", () => {
  const rows = Object.fromEntries(TABLE_NAMES.map((t) => [t, []]));
  const lesson = (id, replaced) => {
    const values = TABLES.memories_and_rules.columns.map(() => null);
    values[TABLES.memories_and_rules.columns.indexOf("id")] = id;
    values[TABLES.memories_and_rules.columns.indexOf("status")] = "superseded";
    values[TABLES.memories_and_rules.columns.indexOf("replaced_by_id")] = replaced;
    return values;
  };
  rows.memories_and_rules = [lesson("cycA", "cycB"), lesson("cycB", "cycA")];
  assert.throws(() => planRestore(rows), /循環/);
});

test("read retry: batch retries only the child failure and preserves its result", async () => {
  const delays = [];
  let calls = 0;
  const rows = await queryReadBatch("staging", [historyRead], {
    sleep: (ms) => delays.push(ms),
    invokeWrangler: async () => {
      if (++calls === 1) throw new WranglerInvokeError({ code: 1 });
      return [{ success: true, results: [{ n: 7 }] }];
    },
  });
  assert.deepEqual(rows, [[{ n: 7 }]]);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [1000]);
});

// A synthetic child boundary for the real CLI path. All responses are local fixture data.
function injectLocalWrangler(r, intercept) {
  const execute = r.deps.execute;
  delete r.deps.execute;
  delete r.deps.resolveIdentity;
  const delays = [];
  r.deps.sleep = (ms) => delays.push(ms);
  r.deps.invokeWrangler = async (args) => {
    assert.equal(args.at(-2), "--command");
    const command = args.at(-1);
    intercept(command);
    const responses = [];
    for (const sql of splitFixtureCommand(command)) {
      responses.push(...(await execute(APP_DATABASES.staging, sql)));
    }
    return responses;
  };
  return delays;
}

test("read retry: standalone count in extract recovers on third attempt", async (t) => {
  const r = await rig(t, false);
  const expected = 'SELECT COUNT(*) AS n FROM "app_users";';
  let calls = 0;
  const delays = injectLocalWrangler(r, (command) => {
    if (command === expected && ++calls < 3) throw new WranglerInvokeError({ code: 1 });
  });
  assert.equal((await extract(r)).storage_status, "保存完了");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 3000]);
});

test("read retry: exhaustion exposes only the three permitted fields of the last failure", async () => {
  let calls = 0;
  const delays = [];
  let last;
  await assert.rejects(
    queryReadBatch("staging", [historyRead], {
      sleep: (ms) => delays.push(ms),
      invokeWrangler: async () => {
        calls++;
        last = new WranglerInvokeError({
          code: calls < 3 ? 7 : "ETIMEDOUT",
          signal: "SIGTERM",
          killed: true,
          message: historyRead,
          stdout: historyRead,
          stderr: historyRead,
        });
        throw last;
      },
    }),
    (err) => {
      assert.equal(err, last);
      assert.equal(
        err.message,
        "D1 実行結果を取得できません（子プロセス詳細は非表示）：終了コード=ETIMEDOUT／シグナル=SIGTERM／タイムアウト=あり",
      );
      assert.ok(!err.message.includes(historyRead));
      return true;
    },
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 3000]);
  for (const info of [null, new SyntaxError("fixture body"), { code: "bad value", signal: "!?" }]) {
    assert.match(
      new WranglerInvokeError(info).message,
      /終了コード=不明／シグナル=なし／タイムアウト=なし$/,
    );
  }
});

test("read retry: restoration stops at first failed DELETE with no delay or second issue", async (t) => {
  const r = await rig(t, false);
  const source = await extract(r);
  let deletes = 0;
  const delays = injectLocalWrangler(r, (command) => {
    if (/^DELETE\b/i.test(command)) {
      deletes++;
      throw new WranglerInvokeError({ code: 7 });
    }
  });
  await r.cli(stagingRestore(source), 1);
  assert.equal(deletes, 1);
  assert.deepEqual(delays, []);
  assert.deepEqual(mutations(r), []);
  assert.ok((await lstat(holdPath(r))).isFile());
});

test("read retry: invalid resolved response, pre-issue callback and mock are never retried", async () => {
  for (const mode of ["response", "beforeIssue", "mock"]) {
    let calls = 0;
    let issued = 0;
    const delays = [];
    const invoke = async () => {
      calls++;
      if (mode === "response") return [{ success: false, results: [] }];
      throw new WranglerInvokeError({ code: 8 });
    };
    const deps = {
      sleep: (ms) => delays.push(ms),
      [mode === "mock" ? "execute" : "invokeWrangler"]: invoke,
    };
    await assert.rejects(
      queryReadBatch(
        "staging",
        [historyRead],
        deps,
        null,
        mode === "beforeIssue"
          ? () => {
              issued++;
            }
          : undefined,
      ),
    );
    assert.equal(calls, 1);
    assert.equal(issued, mode === "beforeIssue" ? 1 : 0);
    assert.deepEqual(delays, []);
  }
});

test("read retry: bound list and execute each recover without repeating a successful list", async () => {
  const target = {
    databaseName: APP_DATABASES.prod,
    accountId: "a".repeat(32),
    databaseId: "aaaaaaaa-1111-2222-3333-444444444444",
  };
  const calls = [];
  const delays = [];
  const rows = await queryReadBatch(
    "prod",
    [historyRead],
    {
      sleep: (ms) => delays.push(ms),
      invokeWrangler: async (args) => {
        const op = args[3];
        calls.push(op);
        if (calls.filter((kind) => kind === op).length === 1)
          throw new WranglerInvokeError({ code: 1 });
        if (op === "list") return [{ name: target.databaseName, uuid: target.databaseId }];
        assert.equal(op, "execute");
        return [{ success: true, results: [{ n: 5 }] }];
      },
    },
    target,
  );
  assert.deepEqual(calls, ["list", "list", "execute", "execute"]);
  assert.deepEqual(delays, [1000, 1000]);
  assert.deepEqual(rows, [[{ n: 5 }]]);
});

test("read retry: successful child with malformed JSON stops once without disclosing its output", async () => {
  for (const stdout of ["", '{"private_fixture":']) {
    let calls = 0;
    const delays = [];
    const invokeWrangler = makeWranglerInvoker(async () => {
      calls++;
      return { stdout };
    });
    await assert.rejects(
      queryReadBatch("staging", [historyRead], { invokeWrangler, sleep: (ms) => delays.push(ms) }),
      (err) => {
        assert.ok(!(err instanceof WranglerInvokeError));
        assert.equal(
          err.message,
          "D1 実行結果を取得できません（子プロセス詳細は非表示）：終了コード=不明／シグナル=なし／タイムアウト=なし",
        );
        assert.equal(err.cause, undefined);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  }
});

test("read retry: child rejection followed by valid JSON recovers after one delay", async () => {
  let calls = 0;
  const delays = [];
  const invokeWrangler = makeWranglerInvoker(async () => {
    if (++calls === 1) throw Object.assign(new Error("private_fixture"), { code: 7 });
    return { stdout: JSON.stringify([{ success: true, results: [{ n: 1 }] }]) };
  });
  const rows = await queryReadBatch("staging", [historyRead], {
    invokeWrangler,
    sleep: (ms) => delays.push(ms),
  });
  assert.deepEqual(rows, [[{ n: 1 }]]);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [1000]);
});

// ---- v7 (design.md sections 4.2 / 4.3): content exclusion of mcp_claim_requests ----

const CANARY = "canary-claim-hash-0001";
// Byte-identity snapshot of a generation folder's files (existing
// preservation objects must not change across a later failure).
async function snapshotDir(dir) {
  const out = new Map();
  for (const n of (await readdir(dir)).sort()) {
    const p = path.join(dir, n);
    if ((await lstat(p)).isFile()) out.set(n, checksum(await readFile(p, "utf8")));
  }
  return out;
}
// A pre-existing failed generation (artifacts settled away, marker and
// content-free failure record left) used as preserved material whose
// byte-identity E6/E7 must confirm alongside completed generations.
async function makeFailedGeneration(r, label) {
  const saved = r.deps.publishFile;
  let calls = 0;
  r.deps.publishFile = async (target, data) => {
    calls++;
    if (calls === 2) throw new Error("fixture publish failure");
    await writeFile(target, data);
  };
  try {
    await r.cli(["extract", "--env", r.env, "--label", label], 1);
  } finally {
    if (saved === undefined) delete r.deps.publishFile;
    else r.deps.publishFile = saved;
  }
  return incompleteGen(r, label);
}
function seedCanary(r) {
  put(r.db, "mcp_claim_requests", {
    job_id: "job",
    connection_id: "conn-x",
    executor_instance_id: "exec-x",
    claim_request_hash: CANARY,
    attempt_generation: 1,
    created_at: "2026-12-20T00:00:00.000Z",
  });
  r.db.exec(
    "UPDATE ai_jobs SET claim_request_hash='canary-job-hash-0002', failure_diagnostic='canary-diagnostic-0003', started_attempt_generation=2 WHERE id='job'",
  );
}

test("v7 E1: excluded table is never content-read; canaries never reach artifacts", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const x = await extract(r, "e1");
  assert.equal(x.storage_status, "保存完了");
  const contentReads = r.log
    .map((e) => e.sql)
    .filter((sql) => sql.includes('FROM "mcp_claim_requests"'));
  assert.deepEqual(contentReads, []);
  const sql = await readFile(sqlPath(x.backup), "utf8");
  for (const c of [CANARY, "canary-job-hash-0002", "canary-diagnostic-0003"])
    assert.ok(!sql.includes(c), c);
  assert.ok(!sql.includes('INSERT INTO "mcp_claim_requests"'));
  const m = JSON.parse(await readFile(manifestPath(x.backup), "utf8"));
  const entry = m.tables.find((e) => e.name === "mcp_claim_requests");
  assert.equal(entry.rows, 0);
  assert.equal(entry.content_excluded, true);
  const v = await verifyBackup(x.backup);
  assert.deepEqual(v.rows.mcp_claim_requests, []);
});

test("v7 E2: self-consistent forged artifact with excluded-table rows is rejected", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "e2");
  const row = ["job", "conn-x", "exec-x", "a".repeat(64), 1, "2026-12-20T00:00:00.000Z"];
  const lit = (v) =>
    v === null
      ? "NULL"
      : typeof v === "number"
        ? JSON.stringify(v)
        : "CAST(X'" + Buffer.from(v, "utf8").toString("hex") + "' AS TEXT)";
  const line =
    'INSERT INTO "mcp_claim_requests" ("job_id", "connection_id", "executor_instance_id", "claim_request_hash", "attempt_generation", "created_at") VALUES (' +
    row.map(lit).join(", ") +
    ");\n";
  const m = JSON.parse(await readFile(manifestPath(x.backup), "utf8"));
  const entry = m.tables.find((e) => e.name === "mcp_claim_requests");
  const h = checksum("[" + JSON.stringify(row) + "]");
  entry.rows = 1;
  entry.sha256 = h;
  entry.audit_sha256 = h;
  const sql = (await readFile(sqlPath(x.backup), "utf8")) + line;
  m.data_bytes = Buffer.byteLength(sql);
  m.data_sha256 = checksum(sql);
  await writeFile(sqlPath(x.backup), sql);
  await writeFile(manifestPath(x.backup), JSON.stringify(m, null, 2) + "\n");
  await assert.rejects(verifyBackup(x.backup), /内容除外テーブルの行が含まれています/);
});

test("v7 section 4.2-5: dropping the content_excluded marker breaks verification", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "marker");
  const m = JSON.parse(await readFile(manifestPath(x.backup), "utf8"));
  delete m.tables.find((e) => e.name === "mcp_claim_requests").content_excluded;
  await writeFile(manifestPath(x.backup), JSON.stringify(m, null, 2) + "\n");
  await assert.rejects(verifyBackup(x.backup), /manifest/);
});

test("v7 E5a-d: front-stage gate attributes each rejection condition", async (t) => {
  const r = await rig(t);
  const x = await extract(r, "e5");
  // The gate is the total pre-persistence decision over the whole
  // artifact (design.md section 4.3.4-1), so the pure fixtures form one
  // complete conforming artifact: every table present with no rows,
  // the SQL exactly the deterministic assembly of those rows (the
  // header alone, anchored to a real extract's first line), and every
  // manifest entry exactly the entry derived from the rows.
  const realSql = await readFile(sqlPath(x.backup), "utf8");
  const emptySql = realSql.slice(0, realSql.indexOf("\n") + 1);
  const emptyRows = Object.fromEntries(TABLE_NAMES.map((t) => [t, []]));
  const emptyEntry = (t) => {
    const d = TABLES[t];
    const base = {
      name: t,
      columns: d.columns,
      nullified: d.redact,
      audit_excluded_columns: d.auditExclude,
      rows: 0,
      sha256: checksum("[]"),
      audit_sha256: checksum("[]"),
    };
    return d.contentExcluded ? { ...base, content_excluded: true } : base;
  };
  const emptyTables = TABLE_NAMES.map(emptyEntry);
  assert.equal(frontStageRejection(emptyRows, emptySql, emptyTables), null);
  // E5a: rows present in the fetch result
  assert.equal(
    frontStageRejection(
      { ...emptyRows, mcp_claim_requests: [["job", "c", "e", "h", 1, "t"]] },
      emptySql,
      emptyTables,
    ),
    "front-rows",
  );
  // E5a': a redacted cell carrying a value is fetched content too
  const hashIdx = TABLES.ai_jobs.columns.indexOf("claim_request_hash");
  const leakedRow = Array(TABLES.ai_jobs.columns.length).fill(null);
  leakedRow[hashIdx] = "x";
  assert.equal(
    frontStageRejection({ ...emptyRows, ai_jobs: [leakedRow] }, emptySql, emptyTables),
    "front-rows",
  );
  // E5b: INSERT for the excluded table present in the assembled SQL
  const sqlLine =
    'INSERT INTO "mcp_claim_requests" ("job_id", "connection_id", "executor_instance_id", "claim_request_hash", "attempt_generation", "created_at") VALUES (CAST(X\'6a6f62\' AS TEXT), CAST(X\'63\' AS TEXT), CAST(X\'65\' AS TEXT), CAST(X\'68\' AS TEXT), 1, CAST(X\'74\' AS TEXT));\n';
  assert.equal(frontStageRejection(emptyRows, emptySql + sqlLine, emptyTables), "front-sql");
  // E5b': SQL content the fetch result does not contain -- an INSERT
  // for an ordinary table, or any extra text -- is not the assembly of
  // the rows and is refused on the SQL side as well
  assert.equal(
    frontStageRejection(
      emptyRows,
      emptySql + 'INSERT INTO "ai_jobs" ("id") VALUES (CAST(X\'31\' AS TEXT));\n',
      emptyTables,
    ),
    "front-sql",
  );
  assert.equal(frontStageRejection(emptyRows, emptySql + "-- extra\n", emptyTables), "front-sql");
  // E5c: manifest entry keeps the fixed shape but carries forged values
  const forged = emptyTables.map((e) =>
    e.name === "mcp_claim_requests"
      ? { ...e, rows: 3, sha256: "0".repeat(64), audit_sha256: "0".repeat(64) }
      : e,
  );
  assert.equal(frontStageRejection(emptyRows, emptySql, forged), "front-manifest");
  // E5c': the same for an ordinary table's entry
  const forgedNormal = emptyTables.map((e) => (e.name === "ai_jobs" ? { ...e, rows: 5 } : e));
  assert.equal(frontStageRejection(emptyRows, emptySql, forgedNormal), "front-manifest");
  // E5d: entry missing, key set broken, or rows not an array -> undecidable
  assert.equal(
    frontStageRejection(
      emptyRows,
      emptySql,
      emptyTables.filter((e) => e.name !== "mcp_claim_requests"),
    ),
    "front-undecidable",
  );
  const broken = emptyTables.map((e) => {
    if (e.name !== "mcp_claim_requests") return e;
    const { content_excluded, ...rest } = e;
    return rest;
  });
  assert.equal(frontStageRejection(emptyRows, emptySql, broken), "front-undecidable");
  assert.equal(
    frontStageRejection({ mcp_claim_requests: "bogus" }, emptySql, emptyTables),
    "front-undecidable",
  );
  // Whole-artifact regularity: a fetch result taken out of its regular
  // form -- extra or missing table, wrong cell count, non-scalar cell
  // -- cannot be judged conforming either.
  assert.equal(
    frontStageRejection({ ...emptyRows, bogus_table: [] }, emptySql, emptyTables),
    "front-undecidable",
  );
  const missingTable = { ...emptyRows };
  delete missingTable.ai_jobs;
  assert.equal(frontStageRejection(missingTable, emptySql, emptyTables), "front-undecidable");
  assert.equal(
    frontStageRejection({ ...emptyRows, ai_jobs: [[null]] }, emptySql, emptyTables),
    "front-undecidable",
  );
  const objectCell = Array(TABLES.ai_jobs.columns.length).fill(null);
  objectCell[0] = {};
  assert.equal(
    frontStageRejection({ ...emptyRows, ai_jobs: [objectCell] }, emptySql, emptyTables),
    "front-undecidable",
  );
  // Fail-closed shapes: an input that cannot be judged is never conforming.
  assert.equal(frontStageRejection(undefined, emptySql, emptyTables), "front-undecidable");
  assert.equal(frontStageRejection(null, emptySql, emptyTables), "front-undecidable");
  assert.equal(frontStageRejection({}, emptySql, emptyTables), "front-undecidable");
  assert.equal(frontStageRejection(emptyRows, undefined, emptyTables), "front-undecidable");
  assert.equal(frontStageRejection(emptyRows, 42, emptyTables), "front-undecidable");
  assert.equal(frontStageRejection(emptyRows, "", emptyTables), "front-undecidable");
  assert.equal(frontStageRejection(emptyRows, emptySql, undefined), "front-undecidable");
  assert.equal(
    frontStageRejection(emptyRows, emptySql, [
      ...emptyTables,
      emptyTables.find((e) => e.name === "mcp_claim_requests"),
    ]),
    "front-undecidable",
  );
  assert.equal(
    frontStageRejection(emptyRows, emptySql, [...emptyTables, { name: "bogus_table" }]),
    "front-undecidable",
  );
});

test("v7 E6: mid-publish write failure removes artifacts and leaves a content-free record", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const prior = await extract(r, "e6-prior");
  const priorSnap = await snapshotDir(prior.backup);
  const failedPrior = await makeFailedGeneration(r, "e6-failedprior");
  const failedSnap = await snapshotDir(failedPrior);
  r.drive.log.length = 0;
  const calls = [];
  r.deps.publishFile = async (target, data) => {
    calls.push(path.basename(target));
    if (calls.length === 2) throw new Error("fixture publish failure");
    await writeFile(target, data);
  };
  const gen = incompleteGen(r, "e6");
  await r.cli(["extract", "--env", "staging", "--label", "e6"], 1);
  assert.deepEqual(calls, ["data.sql", "manifest.json"]);
  assert.deepEqual((await readdir(gen)).sort(), [".failure.json", ".incomplete"]);
  const raw = await readFile(path.join(gen, ".failure.json"), "utf8");
  assert.ok(!raw.includes(CANARY));
  const rec = JSON.parse(raw);
  assert.deepEqual(Object.keys(rec).sort(), ["marker", "reason", "settlement", "stage"]);
  assert.equal(rec.stage, "publish");
  assert.equal(rec.marker, "present");
  assert.equal(rec.settlement, "removed");
  assert.deepEqual(r.drive.log, []);
  assert.deepEqual(await snapshotDir(prior.backup), priorSnap);
  assert.deepEqual(await snapshotDir(failedPrior), failedSnap);
});

test("v7 E7(i): failure at the pre-upload verification removes artifacts (stage verify)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const prior = await extract(r, "e7i-prior");
  const priorSnap = await snapshotDir(prior.backup);
  const failedPrior = await makeFailedGeneration(r, "e7i-failedprior");
  const failedSnap = await snapshotDir(failedPrior);
  r.drive.log.length = 0;
  // Tamper data.sql as it is published so the extract's own verifyBackup
  // rejects the generation before uploadVerified is entered.
  r.deps.publishFile = async (target, data) => {
    if (path.basename(target) === "data.sql")
      data = Buffer.concat([Buffer.from(data), Buffer.from("x")]);
    await writeFile(target, data, { mode: 0o600 });
    await fs.chmod(target, 0o600);
  };
  const gen = incompleteGen(r, "e7i");
  await r.cli(["extract", "--env", "staging", "--label", "e7i"], 1);
  assert.match(r.err.at(-1), /extract verify 失敗/);
  assert.deepEqual((await readdir(gen)).sort(), [".failure.json", ".incomplete"]);
  const raw = await readFile(path.join(gen, ".failure.json"), "utf8");
  assert.ok(!raw.includes(CANARY));
  const rec = JSON.parse(raw);
  assert.equal(rec.stage, "verify");
  assert.equal(rec.settlement, "removed");
  assert.deepEqual(r.drive.log, []);
  assert.deepEqual(await snapshotDir(prior.backup), priorSnap);
  assert.deepEqual(await snapshotDir(failedPrior), failedSnap);
});

test("v7 E7(iii): Drive-stage failure removes artifacts and the generation is not adopted", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const prior = await extract(r, "e7-prior");
  const priorSnap = await snapshotDir(prior.backup);
  const failedPrior = await makeFailedGeneration(r, "e7-failedprior");
  const failedSnap = await snapshotDir(failedPrior);
  // "lost-data": data.sql reaches Drive but its response is lost, so the
  // failure surfaces at the Drive stage after both verifications passed.
  r.drive.scenario = "lost-data";
  const gen = incompleteGen(r, "e7");
  await r.cli(["extract", "--env", "staging", "--label", "e7"], 1);
  assert.match(r.err.at(-1), /extract upload 失敗/);
  assert.deepEqual((await readdir(gen)).sort(), [".failure.json", ".incomplete"]);
  const raw = await readFile(path.join(gen, ".failure.json"), "utf8");
  assert.ok(!raw.includes(CANARY));
  const rec = JSON.parse(raw);
  assert.deepEqual(Object.keys(rec).sort(), ["marker", "reason", "settlement", "stage"]);
  assert.equal(rec.stage, "upload");
  assert.equal(rec.marker, "present");
  assert.equal(rec.settlement, "removed");
  // (f') The generation was not adopted on the Drive side: only the lost
  // data.sql upload was attempted; no complete file set exists there.
  const folder = [...r.drive.folders.values()].find(
    (f) => f.name === "staging--" + path.basename(gen),
  );
  assert.ok(folder);
  assert.deepEqual(
    folder.files.map((f) => f.name),
    ["data.sql"],
  );
  // With the artifacts removed, the generation cannot be resumed.
  r.drive.scenario = null;
  await r.cli(["upload", "--backup", gen], 1);
  assert.deepEqual(await snapshotDir(prior.backup), priorSnap);
  assert.deepEqual(await snapshotDir(failedPrior), failedSnap);
});

test("v7 E7(ii): failure at re-verification inside extract removes artifacts (stage reverify)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const prior = await extract(r, "e7ii-prior");
  const priorSnap = await snapshotDir(prior.backup);
  const failedPrior = await makeFailedGeneration(r, "e7ii-failedprior");
  const failedSnap = await snapshotDir(failedPrior);
  r.drive.log.length = 0;
  const gen = incompleteGen(r, "e7ii");
  // Tamper data.sql at the moment uploadVerified reaches its
  // re-verification, after the extract's own verification has passed on
  // the same bytes: the failure is observed at the reverify boundary of
  // the real extract path, and its settlement is measured here (not
  // inferred from another operation's rejection).
  r.deps.onStage = (s) => {
    if (s === "reverify") appendFileSync(path.join(gen, "data.sql"), "x");
  };
  await r.cli(["extract", "--env", "staging", "--label", "e7ii"], 1);
  assert.match(r.err.at(-1), /extract reverify 失敗/);
  assert.deepEqual((await readdir(gen)).sort(), [".failure.json", ".incomplete"]);
  const raw = await readFile(path.join(gen, ".failure.json"), "utf8");
  assert.ok(!raw.includes(CANARY));
  const rec = JSON.parse(raw);
  assert.deepEqual(Object.keys(rec).sort(), ["marker", "reason", "settlement", "stage"]);
  assert.equal(rec.stage, "reverify");
  assert.equal(rec.settlement, "removed");
  // (f') The re-verification failed before any Drive call: nothing was
  // sent and no Drive generation was created for this label.
  assert.deepEqual(r.drive.log, []);
  assert.deepEqual(await snapshotDir(prior.backup), priorSnap);
  assert.deepEqual(await snapshotDir(failedPrior), failedSnap);
});

test("v7 upload command: re-verification rejects a tampered generation before any Drive call", async (t) => {
  // Scope: this measures the upload command's own re-verification
  // rejection only. It is not evidence for the extract-path reverify
  // boundary (E7(ii) above): a different operation, separately measured.
  const r = await rig(t);
  const copies = capturePublished(r);
  r.drive.scenario = "missing";
  const gen = incompleteGen(r, "e7ii");
  await r.cli(["extract", "--env", "staging", "--label", "e7ii"], 1);
  await restorePublished(gen, copies);
  await fs.appendFile(path.join(gen, "data.sql"), "x");
  r.drive.log.length = 0;
  r.drive.scenario = null;
  await r.cli(["upload", "--backup", gen], 1);
  assert.deepEqual(r.drive.log, []);
});

// E5 joined evidence (design.md section 4.3.3 E5): each rejection
// condition is injected at the layer the design names for it (fetch
// result / assembled SQL / manifest object) and is judged by the real
// frontStageRejection inside the real extract -- the gate is never
// replaced. One run per condition shows, as a single body of evidence:
// the extract aborts, the failure record attributes the injected
// condition's fixed identifier, the publish layer observed zero write
// calls for the artifacts, no Drive call happened, and no canary
// remains anywhere in the generation folder.
async function assertFrontRejection(r, label, id) {
  const gen = incompleteGen(r, label);
  await r.cli(["extract", "--env", "staging", "--label", label], 1);
  assert.match(r.err.at(-1), new RegExp("前段拒否: " + id));
  assert.deepEqual(r.drive.log, []);
  assert.deepEqual((await readdir(gen)).sort(), [".failure.json", ".incomplete"]);
  const raw = await readFile(path.join(gen, ".failure.json"), "utf8");
  assert.ok(!raw.includes(CANARY));
  const rec = JSON.parse(raw);
  assert.deepEqual(Object.keys(rec).sort(), ["marker", "reason", "stage"]);
  assert.equal(rec.stage, "front-check");
  assert.equal(rec.reason, id);
  for (const n of await readdir(gen))
    assert.ok(!(await readFile(path.join(gen, n), "utf8")).includes(CANARY), n);
}

test("v7 E5a integration: contaminated fetch result is refused by the real gate (front-rows)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Fetch-layer injection (design E5a): the fetch result carries a row
  // of the content-excluded table holding the canary.
  r.deps.transformRows = (rows) => ({
    ...rows,
    mcp_claim_requests: [["job", "conn-x", "exec-x", CANARY, 1, "2026-12-20T00:00:00.000Z"]],
  });
  await assertFrontRejection(r, "e5a", "front-rows");
  assert.equal(copies.size, 0);
});

test("v7 E5b integration: contaminated assembled SQL is refused by the real gate (front-sql)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Assembly-layer injection (design E5b): the fetch result stays
  // conforming; the assembled SQL gains an INSERT for the excluded
  // table (values hex-encoded exactly as the real assembler emits).
  const hex = (s) => Buffer.from(s, "utf8").toString("hex");
  const lit = (v) => (typeof v === "number" ? String(v) : "CAST(X'" + hex(v) + "' AS TEXT)");
  const line =
    'INSERT INTO "mcp_claim_requests" ("job_id", "connection_id", "executor_instance_id", "claim_request_hash", "attempt_generation", "created_at") VALUES (' +
    ["job", "conn-x", "exec-x", CANARY, 1, "2026-12-20T00:00:00.000Z"].map(lit).join(", ") +
    ");\n";
  r.deps.transformSql = (sql) => sql + line;
  await assertFrontRejection(r, "e5b", "front-sql");
  assert.equal(copies.size, 0);
});

test("v7 E5c integration: forged manifest entry is refused by the real gate (front-manifest)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Manifest injection (design E5c): rows and SQL stay conforming; the
  // excluded table's manifest entry keeps the fixed key set but carries
  // values of the original content (the seeded row count and forged
  // digests) instead of the fixed empty shape.
  r.deps.transformManifestTables = (tables) =>
    tables.map((e) =>
      e.name === "mcp_claim_requests"
        ? { ...e, rows: 1, sha256: "0".repeat(64), audit_sha256: "0".repeat(64) }
        : e,
    );
  await assertFrontRejection(r, "e5c", "front-manifest");
  assert.equal(copies.size, 0);
});

test("v7 E5d integration: manifest entry with a broken key set is undecidable for the real gate", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Design E5d's example: the manifest entry's key set no longer
  // matches the fixed shape, so conformance cannot be judged.
  r.deps.transformManifestTables = (tables) =>
    tables.map((e) => {
      if (e.name !== "mcp_claim_requests") return e;
      const { content_excluded, ...rest } = e;
      return rest;
    });
  await assertFrontRejection(r, "e5d-keys", "front-undecidable");
  assert.equal(copies.size, 0);
});

test("v7 E5d integration: manifest entry missing is undecidable for the real gate", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  r.deps.transformManifestTables = (tables) =>
    tables.filter((e) => e.name !== "mcp_claim_requests");
  await assertFrontRejection(r, "e5d-missing", "front-undecidable");
  assert.equal(copies.size, 0);
});

test("v7 E5 integration: a redacted cell carrying a value is refused by the real gate (front-rows)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Fetch-layer injection: an ordinary table's row carries a value in
  // a redacted column (claim_request_hash), which the fetch contract
  // nulls out; the gate decides it on the fetch-result side.
  const idx = TABLES.ai_jobs.columns.indexOf("claim_request_hash");
  r.deps.transformRows = (rows) => ({
    ...rows,
    ai_jobs: rows.ai_jobs.map((row, i) =>
      i === 0 ? row.map((v, j) => (j === idx ? CANARY : v)) : row,
    ),
  });
  await assertFrontRejection(r, "e5-redact", "front-rows");
  assert.equal(copies.size, 0);
});

test("v7 E5 integration: SQL content beyond the fetch result is refused by the real gate (front-sql)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Assembly-layer injection: the SQL gains an INSERT for an ordinary
  // table whose content is not in the fetch result. No excluded-table
  // marker is present; the gate refuses because the text is not the
  // deterministic assembly of the rows.
  const hex = (s) => Buffer.from(s, "utf8").toString("hex");
  const line = 'INSERT INTO "ai_jobs" ("id") VALUES (CAST(X\'' + hex(CANARY) + "' AS TEXT));\n";
  r.deps.transformSql = (sql) => sql + line;
  await assertFrontRejection(r, "e5-sql-extra", "front-sql");
  assert.equal(copies.size, 0);
});

test("v7 E5 integration: a row out of regular form is undecidable for the real gate", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Fetch-layer injection: one row loses a cell, so its width no
  // longer matches the table's fixed columns; conformance of the
  // artifact can no longer be decided and the gate fails closed.
  r.deps.transformRows = (rows) => ({
    ...rows,
    ai_jobs: rows.ai_jobs.map((row, i) => (i === 0 ? row.slice(0, -1) : row)),
  });
  await assertFrontRejection(r, "e5-width", "front-undecidable");
  assert.equal(copies.size, 0);
});

test("v7 E5 integration: a forged entry for an ordinary table is refused by the real gate (front-manifest)", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const copies = capturePublished(r);
  // Manifest injection: an ordinary table's entry keeps the fixed key
  // set but reports a row count the fetch result does not have.
  r.deps.transformManifestTables = (tables) =>
    tables.map((e) => (e.name === "ai_jobs" ? { ...e, rows: e.rows + 1 } : e));
  await assertFrontRejection(r, "e5-manifest-normal", "front-manifest");
  assert.equal(copies.size, 0);
});
// Scope note: the gate's non-scalar-cell and SQL-type undecidable
// branches cannot be produced through the real extract (the assembler
// dereferences the fetch result first and always builds a string, so
// such inputs already fail before persistence at the assembly step),
// so those branches are covered by the pure-function tests above; the
// manifest and row-shape branches are covered by the integration
// tests here.

test("v7 settlement: an artifact that cannot be removed surfaces as settlement-unconfirmed", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  r.deps.publishFile = async (target, _data) => {
    if (path.basename(target) === "data.sql") {
      // A non-empty directory at the artifact path cannot be unlinked.
      await fs.mkdir(target);
      await writeFile(path.join(target, "held"), "x");
      return;
    }
    throw new Error("fixture publish failure");
  };
  const gen = incompleteGen(r, "settle-stuck");
  await r.cli(["extract", "--env", "staging", "--label", "settle-stuck"], 1);
  assert.match(r.err.at(-1), /extract publish 失敗・未完了／完了未確認・後始末確認不能/);
  const rec = JSON.parse(await readFile(path.join(gen, ".failure.json"), "utf8"));
  assert.equal(rec.stage, "publish");
  assert.equal(rec.settlement, "unconfirmed");
  assert.ok((await lstat(path.join(gen, "data.sql"))).isDirectory());
  await assert.rejects(lstat(path.join(gen, "manifest.json")), { code: "ENOENT" });
});

test("v7 settlement: one artifact's failed observation stops neither the other artifact nor the record", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  let calls = 0;
  r.deps.publishFile = async (target, data) => {
    calls++;
    if (calls === 2) throw new Error("fixture publish failure");
    await writeFile(target, data);
  };
  // Observation of the first artifact throws a non-ENOENT error: that
  // item alone is unconfirmed; settlement must still dispose and
  // observe the second artifact and write the failure record.
  r.deps.observeFile = async (p) => {
    if (p.endsWith("data.sql"))
      throw Object.assign(new Error("fixture observation failure"), { code: "EIO" });
    try {
      return await lstat(p);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  const gen = incompleteGen(r, "settle-observe");
  await r.cli(["extract", "--env", "staging", "--label", "settle-observe"], 1);
  assert.match(r.err.at(-1), /後始末確認不能/);
  const rec = JSON.parse(await readFile(path.join(gen, ".failure.json"), "utf8"));
  assert.equal(rec.stage, "publish");
  assert.equal(rec.settlement, "unconfirmed");
  // The second artifact was disposed and its absence observed despite
  // the first artifact's failed observation. The first artifact was in
  // fact unlinked, but it is not claimed as confirmed-removed.
  await assert.rejects(lstat(path.join(gen, "manifest.json")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(gen, "data.sql")), { code: "ENOENT" });
});

test("v7 settlement: an unobservable marker is recorded as unconfirmed, never as absent", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  let calls = 0;
  r.deps.publishFile = async (target, data) => {
    calls++;
    if (calls === 2) throw new Error("fixture publish failure");
    await writeFile(target, data);
  };
  r.deps.observeFile = async (p) => {
    if (p.endsWith(".incomplete"))
      throw Object.assign(new Error("fixture observation failure"), { code: "EIO" });
    try {
      return await lstat(p);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  };
  const gen = incompleteGen(r, "settle-marker");
  await r.cli(["extract", "--env", "staging", "--label", "settle-marker"], 1);
  assert.ok(!r.err.at(-1).includes("後始末確認不能"));
  const rec = JSON.parse(await readFile(path.join(gen, ".failure.json"), "utf8"));
  assert.equal(rec.stage, "publish");
  assert.equal(rec.marker, "unconfirmed");
  assert.equal(rec.settlement, "removed");
});

test("v7 settlement: a failure record that cannot be written is reported as unconfirmed settlement", async (t) => {
  const r = await rig(t);
  seedCanary(r);
  const gen = incompleteGen(r, "settle-record");
  let calls = 0;
  r.deps.publishFile = async (target, data) => {
    calls++;
    if (calls === 2) {
      // Block the failure record's own path with a directory, so the
      // settlement's record write fails after both artifacts are gone.
      await mkdir(path.join(gen, ".failure.json"));
      throw new Error("fixture publish failure");
    }
    await writeFile(target, data);
  };
  await r.cli(["extract", "--env", "staging", "--label", "settle-record"], 1);
  assert.match(r.err.at(-1), /後始末確認不能/);
  await assert.rejects(lstat(path.join(gen, "data.sql")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(gen, "manifest.json")), { code: "ENOENT" });
  assert.ok((await lstat(path.join(gen, ".failure.json"))).isDirectory());
});
