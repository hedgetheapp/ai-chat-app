import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { RequestInit, Response } from "miniflare";
import { Miniflare } from "miniflare";
import type { WorkerEnv } from "../src/env";

export const PUBLIC_ORIGIN = "https://app.example.com";
const BETTER_AUTH_SECRET = "test-secret-test-secret-test-secret-1234";
export const RUNNER_AUTH_TOKEN = "dummy-runner-token";
const RUNNER_AUTH_TOKEN_NEXT = "dummy-next-runner-token";

export type Harness = {
  dispatchFetch: (url: string, init?: RequestInit) => Promise<Response>;
  authDb: D1Database;
  appDb: D1Database;
  env: WorkerEnv;
  runnerHub?: DurableObjectNamespace;
  dispose: () => Promise<void>;
};

async function applyMigrations(db: D1Database, directory: URL): Promise<void> {
  const filenames = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();

  for (const filename of filenames) {
    const sql = await readFile(new URL(filename, directory), "utf8");
    const statements =
      filename === "0003_google_session_f.sql"
        ? sql
            .split(/^-- @g1-statement\s*$/m)
            .map((t) => t.trim())
            .filter(Boolean)
        : sql
            .split(/\r?\n/)
            .filter((line) => !line.trimStart().startsWith("--"))
            .join("\n")
            .split(";")
            .map((statement) => statement.trim())
            .filter(Boolean);

    if (statements.length > 0) {
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
  }
}

export async function createHarness(options?: {
  signInLimit?: number;
  runnerHub?: { maxConnectionMs?: number };
}): Promise<Harness> {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("./worker-entry.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "module", "import", "default"],
    external: ["node:*", "cloudflare:*"],
    plugins: [
      {
        name: "resolve-kysely-sqlite-import",
        setup(builder) {
          builder.onLoad({ filter: /kysely-adapter.*\.mjs$/ }, async ({ path }) => {
            const source = await readFile(path, "utf8");

            // 配布ファイルでは import のコメントと引数が別々の行に置かれる。
            const contents = source.replace(
              /await import\(\s*\/\* @vite-ignore \*\/\s*\/.*?\*\/\s*([\w$]+)\s*\)/g,
              'await import("node:sqlite")',
            );

            return { contents, loader: "js" };
          });
        },
      },
    ],
  });
  const [script] = outputFiles;

  if (!script) {
    throw new Error("esbuild did not produce a Worker bundle");
  }

  const maxConnectionMs = options?.runnerHub?.maxConnectionMs;
  const bindings = {
    PUBLIC_ORIGIN,
    BETTER_AUTH_SECRET,
    RUNNER_AUTH_TOKEN,
    RUNNER_AUTH_TOKEN_NEXT,
    ...(maxConnectionMs === undefined ? {} : { RUNNER_WS_MAX_CONNECTION_MS: maxConnectionMs }),
  };
  const mf = new Miniflare({
    modules: true,
    script: script.text,
    // この VM の workerd が対応するテスト専用の日付。
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { AUTH_DB: "auth-test", APP_DB: "app-test" },
    bindings,
    ...(options?.runnerHub
      ? { durableObjects: { RUNNER_HUB: { className: "RunnerHub", useSQLite: true } } }
      : {}),
    ratelimits: {
      SIGNIN_RATE_LIMITER: {
        namespace_id: "1001",
        simple: { limit: options?.signInLimit ?? 100, period: 60 },
      },
    },
  });

  try {
    const [authBinding, appBinding, hubBinding] = await Promise.all([
      mf.getD1Database("AUTH_DB"),
      mf.getD1Database("APP_DB"),
      options?.runnerHub ? mf.getDurableObjectNamespace("RUNNER_HUB") : undefined,
    ]);
    const authDb = authBinding as D1Database;
    const appDb = appBinding as D1Database;
    const runnerHub = hubBinding as unknown as DurableObjectNamespace | undefined;

    await applyMigrations(authDb, new URL("../../../migrations/auth/", import.meta.url));
    await applyMigrations(appDb, new URL("../../../migrations/app/", import.meta.url));

    return {
      dispatchFetch: (url, init) => mf.dispatchFetch(url, init),
      authDb,
      appDb,
      env: {
        ...bindings,
        AUTH_DB: authDb,
        APP_DB: appDb,
        ...(runnerHub ? { RUNNER_HUB: runnerHub } : {}),
      },
      ...(runnerHub ? { runnerHub } : {}),
      dispose: () => mf.dispose(),
    };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
