import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readProcStartTicks, writeJsonAtomic } from "./state-files";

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

export async function reapOrphans(
  registry: ChildrenRegistry,
  killFn: (pid: number, pgid: number) => void = killOrphan,
): Promise<number> {
  let count = 0;

  for (const record of registry.list()) {
    const { pid, pgid, proc_start_ticks: recordedTicks } = record;
    const ticks = readProcStartTicks(pid);
    const matches = recordedTicks === null ? procExists(pid) : ticks === recordedTicks;

    if (matches) {
      try {
        killFn(pid, pgid);
        count += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }

    await registry.unregister(pid);
  }

  return count;
}
