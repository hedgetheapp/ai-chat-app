import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
// Worker の型設定で Node.js 組み込みモジュールの型宣言を読み込む。
import type {} from "miniflare";

// 資格情報の値は記録しない。型にもパスワードやトークンの項目を持たない。
export type AdminOperation = {
  id: string;
  type: "bootstrap" | "password-reset";
  phase: string;
  authSubjectId?: string;
  email?: string;
  startedAt: string;
  updatedAt: string;
  result?: string;
};

export type AdminRecordFile = {
  version: 1;
  operations: AdminOperation[];
};

export interface AdminRecordStore {
  read(): Promise<AdminRecordFile>;
  append(operation: AdminOperation): Promise<void>;
  update(
    id: string,
    patch: Partial<Pick<AdminOperation, "phase" | "authSubjectId" | "email" | "result">> & {
      updatedAt: string;
    },
  ): Promise<void>;
}

export function createFileAdminRecordStore(path: string): AdminRecordStore {
  async function read(): Promise<AdminRecordFile> {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return { version: 1, operations: [] };
      }
      throw error;
    }

    const record: unknown = JSON.parse(content);
    if (
      typeof record !== "object" ||
      record === null ||
      !("version" in record) ||
      record.version !== 1 ||
      !("operations" in record) ||
      !Array.isArray(record.operations)
    ) {
      throw new Error("Invalid admin record file");
    }

    return { version: 1, operations: record.operations };
  }

  async function write(record: AdminRecordFile): Promise<void> {
    // 同じファイルシステム内で置き換え、書き込み中の中断から直前の記録を守る。
    const temporaryDirectory = await mkdtemp(join(dirname(path), ".admin-record-"));
    const temporaryPath = join(temporaryDirectory, "record.json");
    try {
      await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
        mode: 0o600,
      });
      await chmod(temporaryPath, 0o600);
      await rename(temporaryPath, path);
      await chmod(path, 0o600);
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  return {
    read,
    async append(operation) {
      const record = await read();
      record.operations.push(operation);
      await write(record);
    },
    async update(id, patch) {
      const record = await read();
      const operation = record.operations.find((entry) => entry.id === id);
      if (!operation) {
        throw new Error("Admin operation record not found");
      }
      Object.assign(operation, patch);
      await write(record);
    },
  };
}
