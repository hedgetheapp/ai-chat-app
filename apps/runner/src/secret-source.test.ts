import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { createOpCliSecretSource } from "./secret-source";

type Exec = NonNullable<Parameters<typeof createOpCliSecretSource>[0]["execFileFn"]>;
async function fixture(
  run: (source: ReturnType<typeof createOpCliSecretSource>) => Promise<void>,
  execFileFn: Exec,
  withToken = true,
) {
  const dir = await mkdtemp(join(tmpdir(), "u4-fixture-"));
  const tokenFile = join(dir, "dummy-token");
  try {
    if (withToken) await writeFile(tokenFile, "dummy-service-token\n", { mode: 0o600 });
    await run(
      createOpCliSecretSource({
        opBin: "/fixture/op",
        tokenFile,
        vault: "v",
        item: "i",
        field: "f",
        execFileFn,
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("reads the selected field without shell, secret argv or a process-wide token", async () => {
  await fixture(
    async (source) => {
      assert.equal(await source.get(), "dummy-api-value");
    },
    async (file, argv, opts) => {
      assert.equal(file, "/fixture/op");
      assert.deepEqual(argv, [
        "item",
        "get",
        "i",
        "--vault",
        "v",
        "--fields",
        "label=f",
        "--reveal",
      ]);
      assert.equal(opts.timeout, 15000);
      assert.equal(opts.shell, false);
      assert.equal((opts.env as NodeJS.ProcessEnv).OP_SERVICE_ACCOUNT_TOKEN, "dummy-service-token");
      assert.notEqual(opts.env, process.env);
      return { stdout: "dummy-api-value\n" };
    },
  );
});

test("scrubs stdout, stderr and the original exception; failure is not cached", async () => {
  let calls = 0;
  await fixture(
    async (s) => {
      await assert.rejects(
        s.getOrThrow(),
        (e: unknown) =>
          e instanceof Error &&
          e.message === "op_failed" &&
          !("cause" in e) &&
          !("stderr" in e) &&
          !("stdout" in e),
      );
      assert.equal(await s.get(), "next-dummy-key");
      assert.equal(calls, 2);
    },
    async () => {
      if (++calls === 1)
        throw Object.assign(new Error("untrusted dummy stderr"), {
          stdout: "dummy-api-value",
          stderr: "untrusted dummy stderr",
        });
      return { stdout: "next-dummy-key" };
    },
  );
});

test("blank selected field has a fixed reason; normal consumer receives null", async () => {
  await fixture(
    async (s) => {
      await assert.rejects(s.getOrThrow(), { message: "empty_value" });
      assert.equal(await s.get(), null);
    },
    async () => ({ stdout: " \n" }),
  );
});

test("unavailable executable does not expose its path", async () => {
  await fixture(
    async (s) => {
      await assert.rejects(s.getOrThrow(), { message: "op_unavailable" });
    },
    async () => {
      throw Object.assign(new Error("dummy sensitive context"), { code: "ENOENT" });
    },
  );
});

test("unreadable token file: no child invocation", async () => {
  let calls = 0;
  await fixture(
    async (s) => {
      await assert.rejects(s.getOrThrow(), { message: "op_unavailable" });
      assert.equal(await s.get(), null);
      assert.equal(calls, 0);
    },
    async () => {
      ++calls;
      return { stdout: "unexpected" };
    },
    false,
  );
});

test("concurrent reads coalesce; invalidate reloads", async () => {
  let calls = 0;
  await fixture(
    async (s) => {
      assert.deepEqual(await Promise.all([s.get(), s.get()]), ["dummy-1", "dummy-1"]);
      assert.equal(await s.get(), "dummy-1");
      s.invalidate();
      assert.equal(await s.get(), "dummy-2");
      assert.equal(calls, 2);
    },
    async () => ({ stdout: `dummy-${++calls}` }),
  );
});

test("invalidation during an op call prevents stale completion repopulating cache", async () => {
  let finish!: (r: { stdout: string }) => void;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  let calls = 0;
  await fixture(
    async (s) => {
      const first = s.get();
      await started;
      s.invalidate();
      assert.equal(await s.get(), "new-dummy");
      finish({ stdout: "old-dummy" });
      assert.equal(await first, null);
      assert.equal(await s.get(), "new-dummy");
    },
    async () => {
      if (++calls > 1) return { stdout: "new-dummy" };
      return new Promise<{ stdout: string }>((resolve) => {
        finish = resolve;
        signalStarted();
      });
    },
  );
});
