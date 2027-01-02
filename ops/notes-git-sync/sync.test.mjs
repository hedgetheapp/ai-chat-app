import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test from "node:test";
import { makeGit, render, slug, syncSnapshot, within } from "./sync.mjs";
import { batcher, snapshots } from "./worker.mjs";

const note = {
  id: "019ba711-2345-7123-8234-123456789abc",
  title: "設計 ノート",
  revision: 1,
  updated_at: "2027-01-02T00:00:00Z",
  content_md: "本文\n\n# 見出し\n",
  doc_status: "draft",
  project_id: null,
  project_name: null,
};

async function repo(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "notes-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  await mkdir(root);
  const git = makeGit(root);
  await git(["init", "-q"]);
  await git(["config", "--local", "user.name", "Fixture"]);
  await git(["config", "--local", "user.email", "fixture@example.invalid"]);
  return { root, git, dir };
}

test("plain YAML header cannot be injected; body unchanged; all three layouts", () => {
  const data = { ...note, title: '../秘密\\/A\n---\nfoo: "bad"' };
  const result = render(data);
  assert.match(result.rel, /^unaffiliated\/[a-z0-9_秘密-]+_[a-f0-9]{12}\.md$/);
  assert.equal(JSON.parse(result.body.split("\n")[2].slice(7)), data.title);
  assert.equal(result.body.split("\n").slice(7).join("\n"), note.content_md);
  const project = { ...data, project_id: "p1", project_name: "../../開発/本部" };
  assert.match(render(project).rel, /^開発本部_[0-9a-f]{12}\//);
  assert.match(render({ ...project, doc_status: "archived" }).rel, /^archive\//);
  assert.equal(slug("..\\/\x00", "note"), "note");
  assert.throws(() => within("/data/notes", "../notes-other/secret"));
  assert.throws(() => within("/data/notes", "/etc/passwd"));
  assert.notEqual(render(note).rel, render({ ...note, id: "other" }).rel);
});

test("Git transport passes argument array and shell:false; pathspec stays on stdin", async () => {
  const calls = [];
  const text = [];
  const git = makeGit("/fake", (program, args, options, cb) => {
    calls.push({ program, args, options });
    const stdin = new PassThrough();
    stdin.on("data", (buf) => text.push(buf.toString()));
    stdin.on("end", () => cb(null, "ok"));
    return { stdin };
  });
  const value = "title;$(literal)\0";
  assert.equal(
    await git(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], value),
    "ok",
  );
  assert.equal(calls[0].program, "git");
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.cwd, "/fake");
  assert.deepEqual(calls[0].args.slice(-4), [
    "add",
    "-A",
    "--pathspec-from-file=-",
    "--pathspec-file-nul",
  ]);
  assert.equal(text.join(""), value);
});

test("30 s since last relevant change, capture race resets, failed publish retries", async () => {
  let now = 0;
  let key = "a";
  let captured = "a";
  let fail = true;
  let calls = 0;
  const tick = batcher(
    {
      peek: () => key,
      capture: () => ({ key: captured, rows: [captured] }),
    },
    async () => {
      calls++;
      if (fail) throw new Error("transient");
      return 1;
    },
    () => now,
  );
  assert.equal(await tick(), 0);
  now = 29_000;
  key = "b";
  assert.equal(await tick(), 0);
  now = 58_999;
  assert.equal(await tick(), 0);
  now = 59_000;
  captured = "c";
  assert.equal(await tick(), 0);
  key = "c";
  assert.equal(calls, 0);
  now = 89_000;
  await assert.rejects(tick(), /transient/);
  fail = false;
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.equal(calls, 2);
});

test("read-only APP_DB snapshot sees committed documents and project rename", async (t) => {
  const { dir } = await repo(t);
  const file = path.join(dir, "app.sqlite");
  const writer = new DatabaseSync(file);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    writer.close();
  });
  const migration = new URL("../../migrations/app/0001_phase1_initial.sql", import.meta.url);
  writer.exec(await readFile(migration, "utf8"));
  writer.exec("INSERT INTO projects(id,name,created_at,updated_at) VALUES ('p','開発','t','t')");
  writer
    .prepare(
      "INSERT INTO documents(id,project_id,title,content_md,author_type,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    )
    .run(note.id, "p", note.title, note.content_md, "user", note.updated_at, note.updated_at);
  const source = snapshots(reader);
  const initial = source.peek();
  const first = source.capture();
  assert.equal(first.key, initial);
  assert.equal(first.rows[0].content_md, note.content_md);
  assert.equal(first.rows[0].project_name, "開発");
  writer.exec("UPDATE projects SET name='改名' WHERE id='p'");
  assert.notEqual(source.peek(), initial);
  assert.equal(source.capture().rows[0].project_name, "改名");
});

test("local-only tree: one commit per changed batch, rename/archive remove old paths", async (t) => {
  const { root, git } = await repo(t);
  const a = render(note);
  const b = { ...note, id: "other", title: "別のノート" };
  await writeFile(path.join(root, "unrelated.txt"), "not exported");
  assert.equal(await syncSnapshot(root, [note, b]), 2);
  assert.equal(await readFile(path.join(root, a.rel), "utf8"), a.body);
  assert.equal(await syncSnapshot(root, [note, b]), 0);
  const next = { ...note, doc_status: "archived", revision: 2, title: "改題" };
  assert.equal(await syncSnapshot(root, [next, b]), 2);
  assert.equal(await readFile(path.join(root, render(next).rel), "utf8"), render(next).body);
  await assert.rejects(readFile(path.join(root, a.rel)), { code: "ENOENT" });
  assert.equal((await git(["rev-list", "--count", "HEAD"])).trim(), "2");
  assert.equal((await git(["ls-files", "--", "unrelated.txt"])).trim(), "");
  await git(["add", "--", "unrelated.txt"]);
  await assert.rejects(syncSnapshot(root, []), /foreign staged/);
  assert.equal((await git(["rev-list", "--count", "HEAD"])).trim(), "2");
});

test("symlink parent and leaf are rejected; external content is untouched", async (t) => {
  const { root, dir } = await repo(t);
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  const sentinel = path.join(outside, "sentinel");
  await writeFile(sentinel, "untouched");
  const parent = path.join(root, "unaffiliated");
  await symlink(outside, parent);
  await assert.rejects(syncSnapshot(root, [note]), /unsafe export directory/);
  await rm(parent);
  await mkdir(parent);
  await symlink(sentinel, path.join(root, render(note).rel));
  await assert.rejects(syncSnapshot(root, [note]), /not a regular file/);
  assert.equal(await readFile(sentinel, "utf8"), "untouched");
});
