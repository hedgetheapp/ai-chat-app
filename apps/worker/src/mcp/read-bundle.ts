import { resolveEffectiveSettings } from "../settings/resolve";
import {
  binding,
  type C,
  fit,
  int,
  q,
  type R,
  type Row,
  readCursor,
  readPosition,
  reject,
  result,
  snap,
  str,
} from "./read-common";
import { fingerprintOf } from "./snapshot";

const core = `SELECT p.id,p.name,p.description,p.status,p.updated_at,m.id mid,m.name member_name,m.role_title,pm.is_chair,
 pr.id provider_id,pr.supports_model_selection sm,pr.supports_effort_selection se,pr.supports_custom_prompt sp,
 m.default_model,m.default_effort,m.default_custom_prompt,pm.override_model,pm.override_effort,pm.override_custom_prompt,pm.project_prompt_append,
 r.prompt role_prompt
 FROM permitted g JOIN projects p ON p.id=g.id JOIN project_members pm ON pm.project_id=g.id AND pm.member_id=?2 AND pm.is_active=1
 JOIN ai_members m ON m.id=pm.member_id AND m.is_archived=0 JOIN ai_providers pr ON pr.id=m.provider_id
 LEFT JOIN roles r ON r.id=m.role_id WHERE p.id=?6`;
function nullable(r: Row, k: string): string | null {
  const v = r[k];
  if (v === null || typeof v === "string") return v;
  return reject("snapshot_changed");
}
// Map only the resolver's effective values. Unknown/missing outputs must not fall back
// to unprocessed defaults, and no whole resolver/provider object is ever exposed.
function value(e: R, names: string[], supported: boolean): string | null {
  if (!supported) return null;
  for (const k of names) {
    const v = e[k];
    if (v === null || typeof v === "string") return v;
  }
  return reject("snapshot_changed");
}
export async function bundle(c: C, s: R, page: R) {
  const id = str(s.project_id),
    limit = int(page.limit ?? 50, 1, 100),
    sql = (s: string) => q(c, s, id);
  // All source data below come from one read-only D1 batch, even if settings change mid-call.
  const batch = await c.db.batch<Row>([
    sql(core),
    sql(`SELECT z.model_slug,z.is_default,z.is_enabled,z.allowed_efforts_json FROM ai_provider_models z
 JOIN ai_members m ON m.id=?2 AND m.provider_id=z.provider_id WHERE EXISTS(SELECT 1 FROM permitted WHERE id=?6)
 ORDER BY z.sort_order,z.model_slug`),
    sql(`SELECT d.id,d.title,d.doc_kind,d.revision,d.updated_at FROM documents d JOIN permitted g ON g.id=d.project_id
 WHERE d.project_id=?6 AND d.doc_status='canonical' AND d.is_pinned_context=1 ORDER BY d.id`),
    sql(`SELECT t.id,t.title,t.status,t.scheduled_date,t.revision,t.updated_at FROM tasks t JOIN permitted g ON t.project_id=g.id
 WHERE t.project_id=?6 AND t.owner_type='ai_member' AND t.owner_member_id=?2
 AND t.status IN ('todo','in_progress','deferred') ORDER BY t.id`),
    sql(
      "SELECT id,scope_type,title,last_server_seq,last_turn_seq,last_message_at FROM conv WHERE project_id=?6 ORDER BY id",
    ),
  ]);
  const r = batch[0]?.results[0];
  if (!r) reject("not_found");
  const flag = (v: unknown): 0 | 1 => (v === 1 ? 1 : 0);
  const defaults = {
    default_model: nullable(r, "default_model"),
    default_effort: nullable(r, "default_effort"),
    default_custom_prompt: nullable(r, "default_custom_prompt"),
    role_prompt: nullable(r, "role_prompt"),
  };
  const assignment = {
    override_model: nullable(r, "override_model"),
    override_effort: nullable(r, "override_effort"),
    override_custom_prompt: nullable(r, "override_custom_prompt"),
    project_prompt_append: nullable(r, "project_prompt_append"),
  };
  const provider = {
    id: String(r.provider_id),
    supports_model_selection: flag(r.sm),
    supports_effort_selection: flag(r.se),
    supports_custom_prompt: flag(r.sp),
  };
  const models = batch[1]!.results.map((m) => ({
    model_slug: String(m.model_slug),
    is_default: flag(m.is_default),
    is_enabled: flag(m.is_enabled),
    allowed_efforts_json: nullable(m, "allowed_efforts_json"),
  }));
  const effective = await resolveEffectiveSettings(provider, models, defaults, assignment);
  const e = effective as unknown as R;
  if (typeof effective.config_hash !== "string" || !effective.config_hash)
    reject("snapshot_changed");
  const model = value(e, ["effective_model", "model"], !!r.sm),
    effort = value(e, ["effective_effort", "effort"], !!r.se);
  const prompt = value(e, ["effective_custom_prompt", "custom_prompt"], !!r.sp);
  const settings = {
    model,
    effort,
    custom_prompt: prompt,
    project_prompt_append: provider.supports_custom_prompt
      ? assignment.project_prompt_append
      : null,
    config_hash: effective.config_hash,
    adjusted:
      typeof e.adjusted === "boolean"
        ? e.adjusted
        : model !== (assignment.override_model ?? defaults.default_model) ||
          effort !== (assignment.override_effort ?? defaults.default_effort),
  };
  const project = {
    id,
    name: r.name,
    description: r.description,
    status: r.status,
    updated_at: r.updated_at,
    source: "app_db_canonical",
  };
  const member = {
    id: r.mid,
    name: r.member_name,
    role_title: r.role_title,
    is_chair: !!r.is_chair,
    source: "app_db_canonical",
  };
  const docs = batch[2]!.results,
    tasks = batch[3]!.results,
    convs = batch[4]!.results;
  const version = await fingerprintOf({ project, member, settings, docs, tasks, convs });
  if (
    (s.expected_config_hash !== undefined &&
      str(s.expected_config_hash) !== settings.config_hash) ||
    (s.expected_version !== undefined && str(s.expected_version) !== version)
  )
    reject("snapshot_changed");
  const bind = await binding(c, ["bundle", id, version]),
    at = await readPosition(c, page.cursor, "bundle", bind);
  const all = [
    ...docs.map((data) => ({ kind: "document", data })),
    ...tasks.map((data) => ({ kind: "task", data })),
    ...convs.map((data) => ({ kind: "conversation", data })),
  ];
  const start = at === null ? 0 : int(Number(at), 0, all.length);
  const base = [
    await snap("project", id, String(r.updated_at), project),
    await snap("member_settings", String(r.mid) + ":" + id, settings.config_hash, settings),
    await snap("project_bundle", id, version, { version }),
  ];
  return fit(Math.min(limit, all.length - start), async (n) => {
    const taken = all.slice(start, start + n),
      of = (kind: string) => taken.filter((x) => x.kind === kind).map((x) => x.data);
    const objects = await Promise.all(
      taken.map(({ kind, data }) =>
        snap(
          kind,
          String(data.id),
          kind === "conversation"
            ? `last_server_seq=${data.last_server_seq};last_turn_seq=${data.last_turn_seq}`
            : `revision=${data.revision}`,
          data,
        ),
      ),
    );
    return result(
      c,
      [...base, ...objects],
      {
        source: "operational",
        version,
        project,
        member,
        settings,
        pinned_documents: of("document"),
        tasks: of("task"),
        conversations: of("conversation"),
      },
      start + n < all.length ? await readCursor(c, "bundle", bind, String(start + n)) : null,
    );
  });
}
