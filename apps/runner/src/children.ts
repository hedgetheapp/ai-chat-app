import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { processGroupHasLiveMembers, readProcStartTicks, writeJsonAtomic } from "./state-files";

export type ChildRecord = {
  pid: number;
  pgid: number;
  proc_start_ticks: number | null;
  job_id: string;
  started_at: string;
};

type RegistryDeps = { stateDir: string; tmpDir: string };

const filename = "runner.children.json";

function positivePid(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export class ChildrenRegistry {
  private readonly records = new Map<number, ChildRecord>();
  private writes = Promise.resolve();

  constructor(private readonly deps: RegistryDeps) {}

  static async load(deps: RegistryDeps): Promise<ChildrenRegistry> {
    const registry = new ChildrenRegistry(deps);
    const raw = await readFile(join(deps.stateDir, filename), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (raw === null) return registry;

    const records = JSON.parse(raw) as ChildRecord[];
    for (const record of records) {
      if (positivePid(record.pid)) registry.records.set(record.pid, record);
    }
    return registry;
  }

  register(record: ChildRecord): Promise<void> {
    return this.update(record.pid, { ...record });
  }

  unregister(pid: number): Promise<void> {
    return this.update(pid);
  }

  list(): ChildRecord[] {
    return Array.from(this.records.values(), (record) => ({ ...record }));
  }

  private update(pid: number, record?: ChildRecord): Promise<void> {
    const write = this.writes.then(async () => {
      if (!record && !this.records.has(pid)) return;

      const next = new Map(this.records);
      if (record) next.set(pid, record);
      else next.delete(pid);

      await writeJsonAtomic(this.deps.stateDir, this.deps.tmpDir, filename, [...next.values()]);
      if (record) this.records.set(pid, record);
      else this.records.delete(pid);
    });

    this.writes = write.catch(() => undefined);
    return write;
  }
}

function procExists(pid: number): boolean {
  try {
    statSync(`/proc/${pid}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function killOrphan(pid: number, pgid: number): void {
  if (positivePid(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
      return;
    } catch {
      // グループへの送信に失敗した場合は PID を使う。
    }
  }
  process.kill(pid, "SIGKILL");
}

// 記録のプロセスが消えた（または別プロセスに置き換わった）ことを確認する。
// 照合不能（開始時刻が読めない・記録がない）場合は「消えた」とはみなさない。
export function isRecordGone(record: ChildRecord): boolean {
  // リーダーが消えても、同じプロセスグループに子孫が残っていれば「消えた」とは言わない。
  if (processGroupHasLiveMembers(record.pgid)) return false;
  if (!procExists(record.pid)) return true;
  if (record.proc_start_ticks === null) return false;
  const ticks = readProcStartTicks(record.pid);
  if (ticks === null) return false;
  return ticks !== record.proc_start_ticks;
}

export type ReapResult = {
  reaped: number;
  // プロセスは存在するが同一性を照合できなかった記録（シグナルは送っていない）。
  unverifiable: ChildRecord[];
  // シグナルを送ったが終了を確認できなかった記録（記録は保持し、claim を解禁しない）。
  unconfirmed: ChildRecord[];
};

export async function reapOrphans(
  registry: ChildrenRegistry,
  killFn: (pid: number, pgid: number) => void = killOrphan,
  options?: { confirmMs?: number; pollMs?: number },
): Promise<ReapResult> {
  const confirmMs = options?.confirmMs ?? 5_000;
  const pollMs = options?.pollMs ?? 50;
  const result: ReapResult = { reaped: 0, unverifiable: [], unconfirmed: [] };

  for (const record of registry.list()) {
    const { pid, pgid, proc_start_ticks: recordedTicks } = record;

    if (isRecordGone(record)) {
      // リーダーもグループも消えている記録は静かに消す。
      await registry.unregister(pid);
      continue;
    }

    if (!procExists(pid)) {
      // リーダーは消えたがグループに子孫が残っている。新たなシグナルは送らず、
      // グループの消滅を確認できるまで記録を保持する。
      result.unconfirmed.push(record);
      continue;
    }

    const ticks = readProcStartTicks(pid);
    if (recordedTicks === null || ticks === null) {
      // 照合不能：存在するプロセスへはシグナルを送らず、通知対象として返す。
      result.unverifiable.push(record);
      await registry.unregister(pid);
      continue;
    }

    if (ticks !== recordedTicks) {
      // PID が再利用されている。シグナルは送らない。グループが残っていれば記録を保持する。
      if (processGroupHasLiveMembers(pgid)) {
        result.unconfirmed.push(record);
      } else {
        await registry.unregister(pid);
      }
      continue;
    }

    try {
      killFn(pid, pgid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }

    // シグナル送信は終了確認ではない。消滅まで待ってから記録を消す。
    const deadline = Date.now() + confirmMs;
    while (!isRecordGone(record) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    if (isRecordGone(record)) {
      await registry.unregister(pid);
      result.reaped += 1;
    } else {
      result.unconfirmed.push(record);
    }
  }

  return result;
}
