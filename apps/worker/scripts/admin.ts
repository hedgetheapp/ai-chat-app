// このコマンドは Worker のルートに接続されていない。
// パスワードは標準入力からのみ受け取り、引数・記録・ログに残さない。
import process from "node:process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { AdminStateError, bootstrapAdminUser, resetAdminPassword } from "../src/admin/core";
import { createFileAdminRecordStore } from "../src/admin/record";
import { openLocalAdminEnv } from "./local-d1";

const commonOptions = {
  "persist-dir": { type: "string" },
  record: { type: "string" },
  origin: { type: "string" },
} as const;

type CommonArgs = { persistDir: string; recordPath: string; publicOrigin: string };
type AdminArgs = CommonArgs &
  ({ command: "bootstrap"; email: string; displayName: string } | { command: "reset-password" });

function resolveCommonArgs(values: {
  "persist-dir"?: string;
  record?: string;
  origin?: string;
}): CommonArgs {
  return {
    persistDir: values["persist-dir"] ?? "./.local-d1",
    recordPath: values.record ?? process.env.ADMIN_RECORD_PATH ?? "./.admin-record.json",
    publicOrigin: values.origin ?? process.env.PUBLIC_ORIGIN ?? "http://localhost:8787",
  };
}

function readArgs(args: string[]): AdminArgs | undefined {
  const [command, ...options] = args;
  if (command === "bootstrap") {
    const { values } = parseArgs({
      args: options,
      options: { ...commonOptions, email: { type: "string" }, name: { type: "string" } },
    });
    if (!values.email?.trim() || !values.name?.trim()) {
      return undefined;
    }
    return {
      ...resolveCommonArgs(values),
      command,
      email: values.email,
      displayName: values.name,
    };
  }
  if (command === "reset-password") {
    const { values } = parseArgs({ args: options, options: commonOptions });
    return { ...resolveCommonArgs(values), command };
  }
  return undefined;
}

function printUsage(): void {
  const options = "[--persist-dir <dir>] [--record <path>] [--origin <origin>]";
  process.stderr.write(
    `使い方\n` +
      `  tsx scripts/admin.ts bootstrap --email <email> --name <表示名> ${options}\n` +
      `  tsx scripts/admin.ts reset-password ${options}\n`,
  );
}

async function readPassword(): Promise<string | undefined> {
  const { stdin, stderr } = process;
  const terminal = stdin.isTTY === true;
  const silentOutput = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

  // readline は TTY のときだけ raw モードを使い、close 時に解除する。
  // 同じインターフェースで、パイプから一度に届く確認用の行も保持する。
  const reader = createInterface({
    input: stdin,
    output: terminal ? silentOutput : undefined,
    terminal,
    crlfDelay: Infinity,
    historySize: 0,
  });
  reader.on("SIGINT", () => reader.close());
  const lines = reader[Symbol.asyncIterator]();

  async function readLine(prompt: string): Promise<string | undefined> {
    stderr.write(terminal ? prompt : `${prompt}\n`);
    try {
      const line = await lines.next();
      return line.done ? undefined : line.value;
    } finally {
      if (terminal) {
        stderr.write("\n");
      }
    }
  }

  try {
    const password = await readLine("パスワード > ");
    if (password === undefined) {
      return undefined;
    }
    const confirmation = await readLine("パスワードの確認 > ");
    return password.length > 0 && password === confirmation ? password : undefined;
  } finally {
    reader.close();
  }
}

async function main(): Promise<number> {
  let args: AdminArgs | undefined;
  try {
    args = readArgs(process.argv.slice(2));
  } catch {
    // 引数の値を含む可能性があるため、パーサーの例外は表示しない。
  }

  if (!args) {
    printUsage();
    return 1;
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    process.stderr.write("環境変数 BETTER_AUTH_SECRET を設定してください。\n");
    return 1;
  }

  const password = await readPassword();
  if (password === undefined) {
    process.stderr.write("空でない同じパスワードを2回入力してください。\n");
    return 1;
  }

  const local = await openLocalAdminEnv({
    persistDir: args.persistDir,
    publicOrigin: args.publicOrigin,
    secret,
  });

  try {
    const deps = { env: local.env, store: createFileAdminRecordStore(args.recordPath) };
    const result =
      args.command === "bootstrap"
        ? await bootstrapAdminUser(deps, {
            email: args.email,
            displayName: args.displayName,
            password,
          })
        : await resetAdminPassword(deps, { password });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } finally {
    await local.dispose();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof AdminStateError) {
      process.stderr.write(
        `管理操作を停止しました (${error.state})。既存データは変更していません。\n`,
      );
      process.exitCode = 2;
      return;
    }

    // 例外本文やスタックには資格情報が含まれる場合がある。
    process.stderr.write("管理コマンドの実行中にエラーが発生しました。\n");
    process.exitCode = 1;
  },
);
