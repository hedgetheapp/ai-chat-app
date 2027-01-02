import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const safe = /^[a-z0-9_\-\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u;
const suffix = /_([0-9a-f]{12})\.md$/;
const splitPaths = (out) => out.split("\0").filter(Boolean);
const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);

export function slug(text, fallback) {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/gu, "-");
  const value = Array.from(normalized)
    .filter((c) => safe.test(c))
    .slice(0, 48)
    .join("");
  return value || fallback;
}

export function within(root, rel) {
  const absolute = path.resolve(root, rel);
  if (path.isAbsolute(rel) || !absolute.startsWith(root + path.sep)) {
    throw new Error("unsafe export path");
  }
  return absolute;
}

function managedName(rel) {
  const [dir, file, ...rest] = rel.split("/");
  return (
    !rest.length && safe.test(dir) && !!file && suffix.test(file) && safe.test(file.slice(0, -3))
  );
}

export function render(row) {
  const { id, title, revision, updated_at, content_md, doc_status, project_id, project_name } = row;
  for (const s of [id, title, updated_at, content_md, doc_status]) {
    if (typeof s !== "string") throw new Error("invalid documents row");
  }
  if (!id || !Number.isSafeInteger(revision) || revision < 1) throw new Error("invalid identity");
  if (project_id !== null && (typeof project_id !== "string" || typeof project_name !== "string")) {
    throw new Error("missing project for document");
  }
  const dir =
    doc_status === "archived"
      ? "archive"
      : project_id === null
        ? "unaffiliated"
        : slug(project_name, "project") + "_" + digest(project_id);
  const rel = dir + "/" + slug(title, "note") + "_" + digest(id) + ".md";
  if (!managedName(rel)) throw new Error("invalid generated path");
  // JSON quoted strings are YAML double-quoted scalars. Keep the body byte-for-byte.
  const q = (s) =>
    JSON.stringify(s).replace(
      /[\u007f-\u009f\u2028\u2029]/gu,
      (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
    );
  const body = [
    "---",
    "id: " + q(id),
    "title: " + q(title),
    "revision: " + revision,
    "updated_at: " + q(updated_at),
    "---",
    "",
    content_md,
  ].join("\n");
  return { rel, body, id, revision };
}

// No shell, no push, and no inherited Git directory/index overrides. The destination
// repository and its configuration belong exclusively to the local service account.
export function makeGit(root, run = execFile) {
  return (args, input) =>
    new Promise((resolve, reject) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
      );
      env.GIT_TERMINAL_PROMPT = "0";
      const child = run(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "commit.gpgSign=false",
          "--literal-pathspecs",
          ...args,
        ],
        { cwd: root, env, shell: false, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => {
          if (err) reject(new Error("local git " + args[0] + " failed: " + err.code));
          else resolve(stdout);
        },
      );
      child.stdin.on("error", reject);
      child.stdin.end(input);
    });
}

async function statOrNull(file) {
  try {
    return await lstat(file);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return null;
  }
}

function owned(rel, content) {
  const line = content.split("\n", 3);
  if (line[0] !== "---" || !line[1]?.startsWith("id: ") || !line[2]?.startsWith("title: "))
    return null;
  let id;
  try {
    id = JSON.parse(line[1].slice(4));
  } catch {
    return null;
  }
  return typeof id === "string" && suffix.exec(rel)?.[1] === digest(id) ? id : null;
}

async function checkPath(root, rel) {
  if (!managedName(rel)) throw new Error("not an export filename");
  const file = within(root, rel);
  const parent = path.dirname(file);
  const dir = await statOrNull(parent);
  if (dir && (!dir.isDirectory() || (await realpath(parent)) !== parent)) {
    throw new Error("unsafe export directory");
  }
  const stat = await statOrNull(file);
  if (stat && !stat.isFile()) throw new Error("export target is not a regular file");
  return { file, parent, exists: !!stat };
}

export async function syncSnapshot(root, rows) {
  root = path.resolve(root);
  if (
    root === path.parse(root).root ||
    (await realpath(root)) !== root ||
    !(await lstat(path.join(root, ".git"))).isDirectory()
  )
    throw new Error("invalid repository root");
  const git = makeGit(root);
  if ((await git(["rev-parse", "--show-toplevel"])).trimEnd() !== root)
    throw new Error("wrong repository");
  if ((await git(["remote"])).trim())
    throw new Error("export requires a dedicated local-only repo");
  const docs = new Map();
  for (const row of rows) {
    const doc = render(row);
    if (docs.has(doc.rel)) throw new Error("export path collision");
    docs.set(doc.rel, doc);
  }
  const tracked = splitPaths(await git(["ls-files", "-z"]));
  const staged = splitPaths(await git(["diff", "--cached", "--no-renames", "--name-only", "-z"]));
  const pending = new Set();
  const writes = [];
  const removes = [];
  // Record ownership of newly created paths before mutating the tree. A restart
  // after an unstaged export and a subsequent title change must not orphan it.
  const journal = path.join(root, ".git", "notes-sync-pending-v1");
  const journalStat = await statOrNull(journal);
  if (journalStat && !journalStat.isFile()) throw new Error("invalid export journal");
  const intents = new Map(journalStat ? JSON.parse(await readFile(journal, "utf8")) : []);
  const trackedSet = new Set(tracked);
  for (const [rel, id] of intents) {
    if (!managedName(rel) || typeof id !== "string" || suffix.exec(rel)[1] !== digest(id)) {
      throw new Error("invalid export intent");
    }
    if (docs.has(rel) || trackedSet.has(rel)) continue;
    const dest = await checkPath(root, rel);
    if (!dest.exists) continue;
    if (owned(rel, await readFile(dest.file, "utf8")) !== id)
      throw new Error("unexpected pending file");
    removes.push(dest.file);
  }
  for (const [rel, doc] of docs) {
    const dest = await checkPath(root, rel);
    if (dest.exists) {
      const old = await readFile(dest.file, "utf8");
      if (owned(rel, old) !== doc.id) throw new Error("refusing to overwrite foreign file");
      if (old === doc.body) continue;
    }
    writes.push([dest, doc.body]);
    pending.add(rel);
  }
  // Only previously exported paths may be retired. Verify the indexed identity;
  // foreign tracked notes/README files are not treated as disappeared documents.
  for (const rel of tracked) {
    if (docs.has(rel) || !managedName(rel)) continue;
    const prior = owned(rel, await git(["show", ":" + rel]));
    if (!prior) continue;
    const dest = await checkPath(root, rel);
    if (dest.exists) {
      if (owned(rel, await readFile(dest.file, "utf8")) !== prior)
        throw new Error("unexpected old file");
      removes.push(dest.file);
    }
    pending.add(rel);
  }
  // Admit an interrupted staging run only when each path belongs to this export.
  for (const rel of staged) {
    if (docs.has(rel) || pending.has(rel)) continue;
    if (
      !managedName(rel) ||
      tracked.includes(rel) ||
      !owned(rel, await git(["show", "HEAD:" + rel]))
    ) {
      throw new Error("foreign staged changes: not committing");
    }
  }
  for (const rel of docs.keys()) if (!trackedSet.has(rel)) pending.add(rel);
  for (const [rel, doc] of docs) if (!trackedSet.has(rel)) intents.set(rel, doc.id);
  if (intents.size) {
    const tmp = journal + "." + randomUUID();
    await writeFile(tmp, JSON.stringify([...intents]), { flag: "wx", mode: 0o600 });
    await rename(tmp, journal);
  }
  for (const [dest, body] of writes) {
    await mkdir(dest.parent, { recursive: true, mode: 0o700 });
    const tmp = path.join(dest.parent, "." + randomUUID() + ".tmp");
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    try {
      await rename(tmp, dest.file);
    } catch (e) {
      await unlink(tmp);
      throw e;
    }
  }
  for (const file of removes) await unlink(file);
  // Re-stage current desired paths with prior staged changes even if their
  // working copy already converged, so a stale index cannot win after restart.
  for (const rel of staged) if (docs.has(rel)) pending.add(rel);
  if (pending.size) {
    await git(
      ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      [...pending].join("\0") + "\0",
    );
  }
  const changed = splitPaths(await git(["diff", "--cached", "--no-renames", "--name-only", "-z"]));
  if (changed.length) {
    if (changed.some((rel) => !pending.has(rel) && !staged.includes(rel)))
      throw new Error("unexpected index change");
    const revisions = changed.map((rel) => docs.get(rel)?.revision).filter((v) => v !== undefined);
    const range = revisions.length
      ? revisions.reduce((p, v) => [Math.min(p[0], v), Math.max(p[1], v)], [Infinity, 0]).join("..")
      : "removed";
    await git(["commit", "-m", "notes: sync " + changed.length + " files (rev " + range + ")"]);
  }
  if (intents.size || journalStat) await unlink(journal);
  return changed.length;
}
