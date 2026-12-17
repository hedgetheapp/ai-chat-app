import {
  check,
  count,
  date,
  id,
  isAuth,
  type Member,
  member,
  members,
  nonempty,
  nullable,
  problem,
  providers,
  record,
  request,
  rows,
  safeId,
  setArchive,
  together,
  unique,
} from "./members-api";
import { activeFor, allAssignments } from "./project-members-api";
import type { ProviderItem } from "./types";
export type Kind = "providers" | "members";
export type ProtectionRow = {
  id: string;
  title: string;
  target_member_name: string;
  project_name: string | null;
  status: "queued" | "running" | "handoff";
  created_at: string;
  started_at: string | null;
};
export type Protection = { counts: { queued: number; working: number }; jobs: ProtectionRow[] };
export function parseProtection(o: Record<string, unknown>): Protection {
  const c = record(o.counts),
    counts = { queued: count(c.queued), working: count(c.working) };
  const jobs = unique(
    rows(o.jobs, (x): ProtectionRow => {
      const j = record(x);
      check(j.status === "queued" || j.status === "running" || j.status === "handoff");
      return {
        id: id(j.id),
        title: nonempty(j.title),
        target_member_name: nonempty(j.target_member_name),
        project_name: nullable(j.project_name),
        status: j.status,
        created_at: date(j.created_at),
        started_at: j.started_at === null ? null : date(j.started_at),
      };
    }),
  );
  // 表示はサーバー値のみ。不完全なレスポンスを正常なスナップショットにしない。
  check(
    jobs.length === counts.queued + counts.working &&
      jobs.filter((j) => j.status === "queued").length === counts.queued,
  );
  return { counts, jobs };
}
export type Target =
  | { kind: "providers"; item: ProviderItem; names: string[] | null }
  | { kind: "members"; item: Member; total: number | null };
async function target(kind: Kind, key: string, s: AbortSignal): Promise<Target> {
  if (kind === "members") {
    const [item, list] = await together([member(key, s), allAssignments(s)]);
    return { kind, item, total: activeFor(list, key)?.length ?? null };
  }
  const [list, names] = await together([
    providers(s),
    members(s, "", true)
      .then((ms) => ms.filter((m) => m.provider_id === key).map((m) => m.name))
      .catch((e: unknown) => {
        if (isAuth(problem(e))) throw e;
        return null;
      }),
  ]);
  const item = list.find((v) => v.id === key);
  check(item);
  date(item.updated_at);
  return { kind, item, names: names?.length === item.member_count ? names : null };
}
export async function getSnapshot(kind: Kind, key: string, s: AbortSignal) {
  const [subject, protection] = await together([
    target(kind, key, s),
    request(kind + "/" + safeId(key) + "/protection-jobs", parseProtection, s),
  ]);
  return { subject, protection };
}
export function reached(t: Target) {
  return t.kind === "providers" ? t.item.is_enabled === 0 : t.item.is_archived === 1;
}
export function confirmTarget(t: Target, s: AbortSignal) {
  if (t.kind === "members") return setArchive(t.item, 1, s);
  const p = t.item;
  return request(
    "providers/" + safeId(p.id) + "/enabled",
    (o) => {
      check(o.is_enabled === 0);
      date(o.updated_at);
    },
    s,
    "POST",
    { is_enabled: 0, expected_is_enabled: p.is_enabled, expected_updated_at: p.updated_at },
  );
}
