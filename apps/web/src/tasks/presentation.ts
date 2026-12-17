import { encode } from "./api";
import type { Option } from "./types";

// Shared presentation. S16 does not import S15 UI components for these helpers.
export function projectName(projects: readonly Option[], id: string | null) {
  return id === null
    ? "未所属"
    : (projects.find((p) => p.id === id)?.name ?? "所属名を取得できません");
}
export function noteHref(d: { id: string; project_id: string | null }) {
  const base = d.project_id ? "/projects/" + encode(d.project_id) : "/documents/unaffiliated";
  return base + "#document-" + encode(d.id);
}
