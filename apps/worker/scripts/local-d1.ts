import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import type { WorkerEnv } from "../src/env";

async function applyMigrations(db: D1Database, directory: URL): Promise<void> {
  const filenames = (await readdir(fileURLToPath(directory)))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS d1_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
    )
    .run();

  const { results } = await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
  const applied = new Set(results.map(({ name }) => name));

  for (const filename of filenames) {
    if (applied.has(filename)) {
      continue;
    }

    const sql = await readFile(fileURLToPath(new URL(filename, directory)), "utf8");
    const statements = sql
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);

    // SQL と適用履歴を同じ batch に入れ、途中失敗時はファイル単位で再試行できるようにする。
    await db.batch([
      ...statements.map((statement) => db.prepare(statement)),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(filename),
    ]);
  }
}

export async function openLocalAdminEnv(options: {
  persistDir: string;
  publicOrigin: string;
  secret: string;
}): Promise<{ env: WorkerEnv; dispose: () => Promise<void> }> {
  const bindings = {
    PUBLIC_ORIGIN: options.publicOrigin,
    BETTER_AUTH_SECRET: options.secret,
  };

  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch: () => new Response("admin-cli") }',
    // ローカル workerd が対応する互換性日付の上限。
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { AUTH_DB: "auth-local", APP_DB: "app-local" },
    d1Persist: options.persistDir,
    bindings,
  });

  try {
    const [authBinding, appBinding] = await Promise.all([
      mf.getD1Database("AUTH_DB"),
      mf.getD1Database("APP_DB"),
    ]);
    const authDb = authBinding as D1Database;
    const appDb = appBinding as D1Database;

    await applyMigrations(authDb, new URL("../../../migrations/auth/", import.meta.url));
    await applyMigrations(appDb, new URL("../../../migrations/app/", import.meta.url));

    return {
      env: {
        ...bindings,
        AUTH_DB: authDb,
        APP_DB: appDb,
        // 管理コマンドは Runner の認証を使用しない。
        RUNNER_AUTH_TOKEN: "admin-cli-unused",
      },
      dispose: () => mf.dispose(),
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
