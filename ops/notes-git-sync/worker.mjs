import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { syncSnapshot } from "./sync.mjs";

export const QUIET_MS = 30_000;
const columns =
  "d.id, d.title, d.revision, d.updated_at, d.doc_status, d.project_id, p.name AS project_name";
const source = " FROM documents d LEFT JOIN projects p ON p.id = d.project_id ORDER BY d.id";

export function snapshots(db) {
  const meta = db.prepare("SELECT " + columns + source);
  const full = db.prepare("SELECT " + columns + ", d.content_md" + source);
  const version = db.prepare("PRAGMA data_version");
  const fingerprint = () => createHash("sha256").update(JSON.stringify(meta.all())).digest("hex");
  let cachedVersion;
  let cachedFingerprint;
  return {
    // data_version is connection-local. Unrelated APP_DB writes may prompt a
    // metadata reread but do not restart the document debounce.
    peek() {
      const n = version.get().data_version;
      if (n !== cachedVersion) {
        cachedFingerprint = fingerprint();
        cachedVersion = n;
      }
      return cachedFingerprint;
    },
    capture() {
      db.exec("BEGIN");
      try {
        const key = fingerprint();
        const rows = full.all();
        db.exec("COMMIT");
        return { key, rows };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

export function batcher(reader, sync, clock = () => performance.now()) {
  let observed;
  let since;
  let published;
  const observe = (key, now) => {
    if (observed !== key) {
      observed = key;
      since = now;
    }
  };
  return async function tick() {
    const now = clock();
    observe(reader.peek(), now);
    if (observed === published || now - since < QUIET_MS) return 0;
    const { key, rows } = reader.capture();
    if (key !== observed) {
      observe(key, now);
      return 0;
    }
    const count = await sync(rows);
    published = key;
    return count;
  };
}

async function main() {
  const dbFile = process.env.NOTES_APP_DB;
  if (!dbFile || !path.isAbsolute(dbFile))
    throw new Error("set NOTES_APP_DB to absolute APP_DB path");
  const root = process.env.NOTES_REPO ?? "/data/notes-repo";
  if (!path.isAbsolute(root)) throw new Error("NOTES_REPO must be absolute");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000");
    const tick = batcher(snapshots(db), (rows) => syncSnapshot(root, rows));
    while (!stopping) {
      try {
        const count = await tick();
        if (count) console.info("notes export: committed %d paths", count);
      } catch (err) {
        // Never print individual note names, content, or Git's stderr.
        console.error("notes export: retrying after failure (%s)", err.code ?? err.name);
        if (!stopping) await sleep(4000);
      }
      if (!stopping) await sleep(1000);
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error("notes export: startup failed (%s)", err.code ?? err.name);
    process.exitCode = 1;
  });
}
