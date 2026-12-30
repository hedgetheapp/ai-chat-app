import type { RpgFrameTier } from "@ai-chat-app/shared";

// 読み取る列だけを組み立て直す。監査記録、承認 payload、任意の未知キーは表示しない。
export const groups = ["awaiting_action", "failed", "working", "waiting", "completed"] as const;
export type Group = (typeof groups)[number];

type ReadValue<T> = (raw: unknown) => T;
type Row = Record<string, unknown>;

function invalid(): never {
  throw new TypeError("Invalid board response");
}

function record(raw: unknown): Row {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
  return raw as Row;
}

function shape<T>(spec: { [K in keyof T]: ReadValue<T[K]> }): ReadValue<T> {
  return (raw) => {
    const data = record(raw);
    const result = {} as T;
    for (const key in spec) result[key] = spec[key](data[key]);
    return result;
  };
}

function list<T>(read: ReadValue<T>): ReadValue<T[]> {
  return (raw) => (Array.isArray(raw) ? raw.map(read) : invalid());
}

function nullable<T>(read: ReadValue<T>): ReadValue<T | null> {
  return (raw) => (raw == null ? null : read(raw));
}

const string = (raw: unknown) => (typeof raw === "string" ? raw : invalid());
const id = (raw: unknown) => string(raw) || invalid();
const flag = (raw: unknown) =>
  typeof raw === "boolean" ? raw : raw === 0 || raw === 1 ? raw === 1 : invalid();
const count = (raw: unknown) =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : invalid();
const date = (raw: unknown) => {
  const value = id(raw);
  return Number.isFinite(Date.parse(value)) ? value : invalid();
};
const tier = (raw: unknown): RpgFrameTier =>
  raw === "bronze" || raw === "silver" || raw === "gold" || raw === "epic" ? raw : invalid();
const group = (raw: unknown) => groups.find((key) => key === raw) ?? invalid();
const kind = (raw: unknown): "job" | "task" | "case" =>
  raw === "job" || raw === "task" || raw === "case" ? raw : invalid();

const text = nullable(string);
const seconds = nullable(count);
const timing = {
  estimated_sec: seconds,
  started_at: nullable(date),
  ended_at: nullable(date),
  actual_sec: seconds,
  elapsed_sec: seconds,
};
const baton = nullable(
  shape({
    source_type: id,
    source_member_id: text,
    source_job_id: text,
    hop_count: seconds,
    max_hops: seconds,
  }),
);
const reason = nullable(shape({ code: text, message: text }));
const task = shape({ id, title: string, status: id });
const note = shape({ id, title: string, doc_status: text });
const accepted = nullable(shape({ effective_model: text, effective_effort: text }));
const reported = {
  provider_session_id: text,
  continuity_state: text,
  actual_model: text,
  actual_effort: text,
  observed_model: text,
  session_state_label: text,
  session_state_reason: text,
};
const status = {
  status: id,
  canonical_status: text,
  status_label: id,
  conversation_id: text,
  message_id: text,
  created_at: date,
  updated_at: date,
  baton,
  error: reason,
};

const card = shape({
  ...status,
  ...timing,
  current_stage: text,
  card_type: kind,
  card_key: id,
  member_id: id,
  group,
  title: string,
  linked_tasks: list(task),
  linked_conversation_id: text,
  related_notes: list(note),
  execution_session: nullable((raw) => {
    const value = record(raw);
    if (!flag(value.has_session) && value.id == null) return null;
    return shape({ id, has_session: flag, provider_session_id: text, continuity_state: text })(raw);
  }),
});
export type Card = ReturnType<typeof card>;
export type Baton = Card["baton"];
export type Timing = Pick<Card, keyof typeof timing>;

const page = { cards: list(card), has_more: flag, next_cursor: text };
const counts = { ...page, total_count: count, omitted_count: count };
const ordinary = shape(counts);
const completed = shape({ ...counts, window_days: count, older_count: count });
const column = shape({
  member_id: id,
  name: string,
  role_title: text,
  connection_label: text,
  is_history_column: flag,
  is_active_assignment: flag,
  is_archived: flag,
  effective_settings: shape({ model: text, effort: text }),
  growth: shape({
    rpg_level: seconds,
    rpg_exp: seconds,
    rpg_frame_tier: nullable(tier),
    total_active_sec: seconds,
    completed_tasks_count: seconds,
    created_docs_count: seconds,
  }),
  action_required_count: count,
  groups: shape({
    awaiting_action: ordinary,
    failed: ordinary,
    working: ordinary,
    waiting: ordinary,
    completed,
  }),
});
export type Column = ReturnType<typeof column>;
export type Bucket = ReturnType<typeof ordinary>;

const legacyBoard = shape({
  project: shape({ id, name: string, status: id }),
  generated_at: date,
  action_required_total: count,
  commander: nullable(
    shape({
      app_user_id: id,
      display_name: string,
      commander_level: seconds,
      commander_exp: seconds,
    }),
  ),
  columns: list(column),
});
export const sectionKeys = [
  "awaiting_action",
  "failed",
  "stopped",
  "review",
  "working",
  "completed",
] as const;
export type BoardSection = (typeof sectionKeys)[number];
function choice<const T extends readonly string[]>(xs: T) {
  return (raw: unknown): T[number] =>
    xs.includes(String(raw)) && typeof raw === "string" ? raw : invalid();
}
const section = choice(sectionKeys);
const caseInfo = shape({
  waiting_on: choice(["self", "member", "external"]),
  condition_kind: choice(["deadline", "event", "wait"]),
  condition_text: id,
  job_id: text,
  revision: count,
});
function sectionCard(raw: unknown) {
  const value = record(raw),
    member = nullable(id)(value.member_id);
  const parsed = card({ ...value, member_id: member ?? "unassigned" });
  if (!member && parsed.card_type !== "case") return invalid();
  return {
    ...parsed,
    member_id: member,
    section: section(value.section),
    project_id: text(value.project_id),
    project_name: text(value.project_name),
    member_name: text(value.member_name),
    seat: nullable(shape({ active: flag, started_at: nullable(date) }))(value.seat),
    case_info: parsed.card_type === "case" ? caseInfo(value.case_info) : null,
  };
}
export type SectionCard = ReturnType<typeof sectionCard>;
export function parseBoard(raw: unknown) {
  const value = record(raw),
    base = {
      ...legacyBoard(raw),
      ...(value.all_action_required_total === undefined
        ? {}
        : { all_action_required_total: count(value.all_action_required_total) }),
    };
  if (value.sections === undefined)
    return { ...base, sections: undefined } as typeof base & {
      sections?: { section: BoardSection; cards: SectionCard[] }[];
    };
  const parsed = list(shape({ section, cards: list(sectionCard) }))(value.sections);
  if (
    parsed.length !== sectionKeys.length ||
    parsed.some(
      (b, i) => b.section !== sectionKeys[i] || b.cards.some((c) => c.section !== b.section),
    )
  )
    return invalid();
  return { ...base, sections: parsed };
}
export type Board = ReturnType<typeof parseBoard>;

export const parsePage = shape({ member_id: id, group, ...page });
export type Page = ReturnType<typeof parsePage>;

const usage = nullable(
  shape({
    input_tokens: seconds,
    output_tokens: seconds,
    thinking_tokens: seconds,
    total_tokens: seconds,
  }),
);
const related = shape({ id, status: id });

export type VerifiedApprovalTarget = {
  kind: "document_revision";
  document_id: string;
  revision: number;
};

// Match the server-owned projection, never the opaque approval_payload.
// A malformed optional projection must not invalidate the rest of the job.
export function parseVerifiedApprovalTarget(raw: unknown): VerifiedApprovalTarget | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Row;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !keys.includes("kind") ||
    !keys.includes("document_id") ||
    !keys.includes("revision") ||
    value.kind !== "document_revision" ||
    typeof value.document_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.document_id) ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    return null;
  return { kind: "document_revision", document_id: value.document_id, revision: value.revision };
}
export const parseDetail = shape({
  job: shape({
    ...status,
    id,
    job_type: id,
    accepted_settings: accepted,
    target_member_name: text,
    target_member_id: text,
    provider_id: text,
    project_id: text,
    turn_seq: seconds,
    timing: shape(timing),
    cancel_requested: flag,
    usage,
    result_message_id: text,
    verified_approval_target: parseVerifiedApprovalTarget,
  }),
  conversation: nullable(
    shape({
      id,
      scope_type: id,
      project_id: text,
      parent_conversation_id: text,
      root_message_id: text,
      title: string,
    }),
  ),
  execution_session: nullable(
    shape({
      id: text,
      ...reported,
      session_state: text,
      committed_turn_count: seconds,
      provider_reported_turns: seconds,
      app_measured_total_sec: seconds,
      usage,
    }),
  ),
  related_tasks: list(task),
  related_notes: list(note),
  arrival_history: list(
    shape({
      id,
      server_seq: count,
      turn_seq: seconds,
      status: text,
      error_code: text,
      created_at: date,
    }),
  ),
  predecessor_job: nullable(related),
  successor_jobs: list(related),
});
export type Detail = ReturnType<typeof parseDetail>;
export type Job = Detail["job"];

export interface Destination {
  projectId: string | null;
  conversationId: string;
  messageId: string | null;
  jobId?: string;
  statusLabel?: string;
  row?: "result" | "notice";
  serverSeq?: number;
}
