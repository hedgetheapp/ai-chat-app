import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export type SecretSource = {
  get(): Promise<string | null>;
  invalidate(): void;
};

type Reason = "op_unavailable" | "op_failed" | "empty_value";
type ExecFileFn = (
  file: string,
  args: string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string }>;
type Options = {
  opBin: string;
  tokenFile: string;
  vault: string;
  item: string;
  field: string;
  execFileFn?: ExecFileFn;
};

function failure(reason: Reason): Error {
  // Never attach the original error (may contain stdout/stderr).
  return new Error(reason);
}

function unavailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES")
  );
}

function childOptions(token: string) {
  const env: NodeJS.ProcessEnv = { OP_SERVICE_ACCOUNT_TOKEN: token };
  for (const name of ["HOME", "PATH", "LANG", "TMPDIR"] as const) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { env, shell: false, timeout: 15_000, encoding: "utf8", windowsHide: true } as const;
}

function runOp(file: string, args: string[], opts: ReturnType<typeof childOptions>) {
  return new Promise<{ stdout: string }>((resolve, reject) => {
    const child = execFile(file, args, opts, (error, stdout) => {
      if (error) reject(failure(unavailable(error) ? "op_unavailable" : "op_failed"));
      else resolve({ stdout });
    });
    // execFile has no stdio:"ignore" option. No bytes are sent; deliver EOF now.
    child.stdin?.end();
  });
}

export function createOpCliSecretSource(options: Options): SecretSource & {
  getOrThrow(): Promise<string>;
} {
  let cached: string | undefined;
  let pending: Promise<string> | undefined;
  let generation = 0;

  async function load(): Promise<string> {
    let token: string;
    try {
      token = (await readFile(options.tokenFile, "utf8")).trim();
    } catch {
      throw failure("op_unavailable");
    }
    if (!token) throw failure("op_unavailable");

    const args = [
      "item",
      "get",
      options.item,
      "--vault",
      options.vault,
      "--fields",
      `label=${options.field}`,
      "--reveal",
    ];
    let value: string;
    try {
      const opts = childOptions(token);
      const result = options.execFileFn
        ? await options.execFileFn(options.opBin, args, opts)
        : await runOp(options.opBin, args, opts);
      value = result.stdout.trim();
    } catch (error) {
      // The native wrapper already sanitizes; the injected function's message is untrusted.
      if (!options.execFileFn && error instanceof Error && error.message === "op_unavailable") {
        throw failure("op_unavailable");
      }
      throw failure(unavailable(error) ? "op_unavailable" : "op_failed");
    }
    if (!value) throw failure("empty_value");
    return value;
  }

  function getOrThrow(): Promise<string> {
    if (cached !== undefined) return Promise.resolve(cached);
    if (pending) return pending;
    const epoch = generation;
    pending = load()
      .then((value) => {
        if (generation !== epoch) throw failure("op_failed");
        cached = value;
        return value;
      })
      .finally(() => {
        if (generation === epoch) pending = undefined;
      });
    return pending;
  }

  return {
    getOrThrow,
    async get() {
      try {
        return await getOrThrow();
      } catch {
        return null;
      }
    },
    invalidate() {
      generation++;
      cached = undefined;
      pending = undefined;
    },
  };
}
