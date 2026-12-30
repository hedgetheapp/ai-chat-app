import {
  getJobStatusMeta,
  type JobStatus,
  ONLINE_WINDOW_SEC,
  type TaskStatus,
} from "@ai-chat-app/shared";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../env";
import type { JobRow } from "../jobs/shared";
import { displayError } from "../observability/diagnostics";
import { type AssignmentRow, invalid, type MemberRow } from "../settings/members";
import { getProject } from "../settings/projects";
import {
  resolveEffectiveSettings,
  type SettingsModel,
  type SettingsProvider,
} from "../settings/resolve";

import { type CaseRow, registerCaseRoutes, type Section, sections } from "./cases";

export type BoardGroupKey = "awaiting_action" | "failed" | "working" | "waiting" | "completed";

const BOARD_GROUPS: readonly BoardGroupKey[] = [
  "awaiting_action",
  "failed",
  "working",
  "waiting",
  "completed",
];

const INITIAL_GROUP_LIMIT = 20;
const HISTORY_WINDOW_DAYS = 7;
const MAX_CARDS_LIMIT = 100;

type BoardRouteOptions = {
  now?: () => number;
};

type ProviderRow = SettingsProvider & {
  display_name: string;
};

type ModelRow = SettingsModel & {
  provider_id: string;
};

type TaskBoardRow = {
  id: string;
  owner_type: string;
  owner_member_id: string | null;
  project_id: string | null;
  title: string;
  status: TaskStatus;
  estimated_sec: number | null;
  started_at: string | null;
  ended_at: string | null;
  actual_sec: number | null;
  linked_conversation_id: string | null;
  linked_job_id: string | null;
  created_at: string;
  updated_at: string;
};

type MessageSnippetRow = {
  id: string;
  content_md: string;
  delivery_status: string;
  structured_actions_json: string | null;
};

type SessionSummaryRow = {
  id: string;
  provider_session_id: string | null;
  continuity_state: string;
};

type DocumentRefRow = {
  id: string;
  title: string;
  doc_status: string;
};

type TaskDocLinkRow = {
  task_id: string;
  document_id: string;
  title: string;
  doc_status: string;
};

type CommanderRow = {
  id: string;
  display_name: string;
  commander_level: number;
  commander_exp: number;
};

type RunnerHeartbeatRow = {
  runner_id: string;
  host_label: string;
  boot_id: string;
  ws_connected: number;
  active_jobs_count: number;
  last_heartbeat_at: string;
};

type BoardCard = {
  card_type: "job" | "task" | "case";
  project_id: string | null;
  section: Section;
  case_info?: Pick<
    CaseRow,
    "waiting_on" | "condition_kind" | "condition_text" | "job_id" | "revision"
  >;
  card_key: string;
  member_id: string | null;
  group: BoardGroupKey;
  title: string;
  status: string;
  canonical_status: string;
  status_label: string;
  current_stage: string | null;
  estimated_sec: number | null;
  started_at: string | null;
  ended_at: string | null;
  actual_sec: number | null;
  elapsed_sec: number | null;
  baton: {
    source_type: string;
    source_member_id: string | null;
    source_job_id: string | null;
    hop_count: number;
    max_hops: number;
  } | null;
  conversation_id: string | null;
  message_id: string | null;
  linked_tasks: Array<{ id: string; title: string; status: TaskStatus }>;
  execution_session: {
    id: string;
    has_session: boolean;
    provider_session_id: string | null;
    continuity_state: string;
  } | null;
  related_notes: Array<{ id: string; title: string; doc_status: string }>;
  error: { code: string | null; message: string | null } | null;
  created_at: string;
  updated_at: string;
  _sort_key: string;
};

type SerializedBoardCard = Omit<BoardCard, "_sort_key">;

type KeysetCursor = {
  sort_key: string;
  card_id: string;
};

function encodeCursor(cursor: KeysetCursor): string {
  const json = JSON.stringify(cursor);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string): KeysetCursor | null {
  try {
    const padded =
      raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (typeof parsed.sort_key === "string" && typeof parsed.card_id === "string") {
      return { sort_key: parsed.sort_key, card_id: parsed.card_id };
    }
  } catch {
    // invalid cursor
  }
  return null;
}

function excerptMessage(contentMd: string | undefined): string | null {
  if (!contentMd) return null;
  const normalized = contentMd.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  return normalized.length <= 80 ? normalized : `${normalized.slice(0, 79)}…`;
}

function parseArtifactDocId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.kind === "ai_artifact" && typeof parsed.document_id === "string") {
      return parsed.document_id;
    }
  } catch {
    // ignore
  }
  return null;
}

// This surface admits only public stage labels, not arbitrary provider text.
const publicBoardStages = new Map<string, string>([
  ["received", "依頼を受領"],
  ["assigned", "担当を割り当て"],
  ["work_started", "作業を開始"],
  ["candidate_saved", "候補を保存"],
  ["checks_started", "試験を開始"],
  ["checks_finished", "チェック完了"],
  ["result_published", "結果を公開"],
  ["考え中", "考え中"],
  ["作業中", "作業中"],
]);

function jobGroupForStatus(status: JobStatus): BoardGroupKey {
  switch (status) {
    case "waiting_approval":
    case "manual_review":
    case "unresumable":
      return "awaiting_action";
    case "failed":
      return "failed";
    case "running":
    case "handoff":
      return "working";
    case "queued":
      return "waiting";
    case "completed":
    case "cancelled":
      return "completed";
  }
}

function jobSection(status: JobStatus): Section {
  if (status === "manual_review") return "review";
  if (status === "unresumable") return "stopped";
  const group = jobGroupForStatus(status);
  return group === "waiting" ? "working" : group;
}
const needsAttention = (section: Section) => section !== "working" && section !== "completed";
const jobStates: readonly JobStatus[] = [
  "waiting_approval",
  "manual_review",
  "unresumable",
  "failed",
  "running",
  "handoff",
  "queued",
  "completed",
  "cancelled",
];
function taskGroupForStatus(status: TaskStatus): BoardGroupKey {
  switch (status) {
    case "in_progress":
      return "working";
    case "todo":
    case "deferred":
      return "waiting";
    case "done":
    case "cancelled":
      return "completed";
  }
}

function taskStatusLabel(status: TaskStatus): string {
  switch (status) {
    case "in_progress":
      return "作業中";
    case "todo":
      return "待機中";
    case "deferred":
      return "延期";
    case "done":
      return "完了";
    case "cancelled":
      return "中断済み";
  }
}

function isDescGroup(group: BoardGroupKey): boolean {
  return group === "awaiting_action" || group === "failed" || group === "completed";
}

function computeSortKey(
  group: BoardGroupKey,
  startedAt: string | null,
  createdAt: string,
  updatedAt: string,
): string {
  switch (group) {
    case "awaiting_action":
    case "failed":
    case "completed":
      return updatedAt;
    case "working":
      return startedAt ?? createdAt;
    case "waiting":
      return createdAt;
  }
}

function compareCards(group: BoardGroupKey, a: BoardCard, b: BoardCard): number {
  if (a._sort_key !== b._sort_key) {
    if (isDescGroup(group)) {
      return a._sort_key > b._sort_key ? -1 : 1;
    }
    return a._sort_key < b._sort_key ? -1 : 1;
  }
  return a.card_key < b.card_key ? -1 : a.card_key > b.card_key ? 1 : 0;
}

function passesCursor(group: BoardGroupKey, card: BoardCard, cursor: KeysetCursor): boolean {
  if (isDescGroup(group)) {
    if (card._sort_key < cursor.sort_key) return true;
    if (card._sort_key === cursor.sort_key && card.card_key > cursor.card_id) return true;
    return false;
  }
  if (card._sort_key > cursor.sort_key) return true;
  if (card._sort_key === cursor.sort_key && card.card_key > cursor.card_id) return true;
  return false;
}

function stripSortKey(card: BoardCard): SerializedBoardCard {
  const { _sort_key: _, ...rest } = card;
  return rest;
}

async function buildProjectCards(
  db: D1Database,
  projectId: string | null,
  nowMs: number,
  memberIdFilter?: string,
): Promise<BoardCard[]> {
  // Only this job's current attempt can describe its current stage. A public
  // summary is not a phase; never project its free text or a previous attempt.
  const jobRows = `SELECT j.*, p.phase AS board_phase FROM ai_jobs j
    LEFT JOIN job_live_progress p ON p.job_id = j.id
      AND p.attempt_generation = j.attempt_generation AND p.kind = 'phase'
      AND j.status IN ('running', 'handoff')
    WHERE 1=1`;
  function query(base: string, pj: string, member: string) {
    const args: string[] = [];
    if (projectId !== null) {
      base += " AND " + pj + " = ?";
      args.push(projectId);
    }
    if (memberIdFilter) {
      base += " AND " + member + " = ?";
      args.push(memberIdFilter);
    }
    const stmt = db.prepare(base);
    return args.length ? stmt.bind(...args) : stmt;
  }
  const [jobsRes, tasksRes, casesRes] = await db.batch([
    query(jobRows, "j.project_id", "j.target_member_id"),
    query(
      "SELECT id, owner_type, owner_member_id, project_id, title, status,estimated_sec, started_at, ended_at, actual_sec,linked_conversation_id, linked_job_id, created_at, updated_at FROM tasks WHERE owner_type='ai_member'",
      "project_id",
      "owner_member_id",
    ),
    query("SELECT * FROM board_cases WHERE 1=1", "project_id", "member_id"),
  ]);
  const jobs = (jobsRes?.results ?? []) as (JobRow & { board_phase: string | null })[];
  const tasks = (tasksRes?.results ?? []) as TaskBoardRow[];

  const linkedTasksByJob = new Map<string, TaskBoardRow[]>();
  const unlinkedTasks: TaskBoardRow[] = [];
  for (const task of tasks) {
    if (task.linked_job_id) {
      const list = linkedTasksByJob.get(task.linked_job_id);
      if (list) list.push(task);
      else linkedTasksByJob.set(task.linked_job_id, [task]);
    } else if (task.owner_member_id) {
      unlinkedTasks.push(task);
    }
  }

  const messageIds = new Set<string>();
  const sessionIds = new Set<string>();
  for (const job of jobs) {
    messageIds.add(job.message_id);
    if (job.result_message_id) messageIds.add(job.result_message_id);
    if (job.execution_session_id) sessionIds.add(job.execution_session_id);
  }
  const taskIds = tasks.map((t) => t.id);

  const msgMap = new Map<string, MessageSnippetRow>();
  const sessionMap = new Map<string, SessionSummaryRow>();
  const docsByTaskId = new Map<string, Array<{ id: string; title: string; doc_status: string }>>();
  const docById = new Map<string, DocumentRefRow>();

  const extraQueries: D1PreparedStatement[] = [];
  let msgIdx = -1;
  let sessionIdx = -1;
  let linkIdx = -1;
  if (messageIds.size > 0) {
    msgIdx = extraQueries.length;
    extraQueries.push(
      db
        .prepare(
          `SELECT id, content_md, delivery_status, structured_actions_json
           FROM messages WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify([...messageIds])),
    );
  }
  if (sessionIds.size > 0) {
    sessionIdx = extraQueries.length;
    extraQueries.push(
      db
        .prepare(
          `SELECT id, provider_session_id, continuity_state
           FROM ai_execution_sessions WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify([...sessionIds])),
    );
  }
  if (taskIds.length > 0) {
    linkIdx = extraQueries.length;
    extraQueries.push(
      db
        .prepare(
          `SELECT l.task_id, d.id AS document_id, d.title, d.doc_status
           FROM task_document_links l
           JOIN documents d ON d.id = l.document_id
           WHERE l.task_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(taskIds)),
    );
  }

  if (extraQueries.length > 0) {
    const extraRes = await db.batch(extraQueries);
    if (msgIdx >= 0) {
      for (const row of (extraRes[msgIdx]?.results ?? []) as MessageSnippetRow[]) {
        msgMap.set(row.id, row);
      }
    }
    if (sessionIdx >= 0) {
      for (const row of (extraRes[sessionIdx]?.results ?? []) as SessionSummaryRow[]) {
        sessionMap.set(row.id, row);
      }
    }
    if (linkIdx >= 0) {
      for (const row of (extraRes[linkIdx]?.results ?? []) as TaskDocLinkRow[]) {
        const list = docsByTaskId.get(row.task_id) ?? [];
        list.push({ id: row.document_id, title: row.title, doc_status: row.doc_status });
        docsByTaskId.set(row.task_id, list);
      }
    }
  }

  // 成果物文書の参照を結果メッセージから解決する
  const artifactDocIds = new Set<string>();
  for (const job of jobs) {
    if (job.result_message_id) {
      const docId = parseArtifactDocId(msgMap.get(job.result_message_id)?.structured_actions_json);
      if (docId) artifactDocIds.add(docId);
    }
  }
  if (artifactDocIds.size > 0) {
    const { results } = await db
      .prepare(
        `SELECT id, title, doc_status FROM documents
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify([...artifactDocIds]))
      .all<DocumentRefRow>();
    for (const doc of results) {
      docById.set(doc.id, doc);
    }
  }

  const cards: BoardCard[] = [];

  for (const job of jobs) {
    const group = jobGroupForStatus(job.status);
    const linked = linkedTasksByJob.get(job.id) ?? [];
    const originMsg = msgMap.get(job.message_id);
    const resultMsg = job.result_message_id ? msgMap.get(job.result_message_id) : undefined;
    const title = linked[0]?.title ?? excerptMessage(originMsg?.content_md) ?? job.job_type;

    const meta = getJobStatusMeta(job.status);
    const hasPartialOutput =
      job.status === "cancelled" && resultMsg?.delivery_status === "cancelled";
    const statusLabel = hasPartialOutput ? "中断済み（途中出力）" : meta.displayLabel;

    const elapsedSec =
      job.status === "running" && job.started_at !== null
        ? Math.max(0, Math.floor((nowMs - Date.parse(job.started_at)) / 1000))
        : null;

    const session = job.execution_session_id ? sessionMap.get(job.execution_session_id) : undefined;

    const noteMap = new Map<string, { id: string; title: string; doc_status: string }>();
    const artifactDocId = parseArtifactDocId(resultMsg?.structured_actions_json);
    if (artifactDocId) {
      const doc = docById.get(artifactDocId);
      if (doc) noteMap.set(doc.id, doc);
    }
    for (const t of linked) {
      for (const note of docsByTaskId.get(t.id) ?? []) {
        noteMap.set(note.id, note);
      }
    }

    const showError =
      job.status === "failed" ||
      job.status === "manual_review" ||
      job.status === "unresumable" ||
      (job.status === "handoff" && job.error_code !== null);

    cards.push({
      card_type: "job",
      project_id: job.project_id,
      section: jobSection(job.status),
      card_key: job.id,
      member_id: job.target_member_id,
      group,
      title,
      status: job.status,
      canonical_status: meta.canonicalStatus,
      status_label: statusLabel,
      current_stage: publicBoardStages.get(job.board_phase ?? "") ?? null,
      estimated_sec: job.estimated_sec,
      started_at: job.started_at,
      ended_at: job.ended_at,
      actual_sec: job.actual_sec,
      elapsed_sec: elapsedSec,
      baton: {
        source_type: job.baton_source_type,
        source_member_id: job.baton_source_member_id,
        source_job_id: job.baton_source_job_id,
        hop_count: job.baton_hop_count,
        max_hops: job.baton_max_hops,
      },
      conversation_id: job.conversation_id,
      message_id: job.message_id,
      linked_tasks: linked.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      execution_session: session
        ? {
            id: session.id,
            has_session: true,
            provider_session_id: session.provider_session_id,
            continuity_state: session.continuity_state,
          }
        : null,
      related_notes: [...noteMap.values()],
      error: showError ? displayError(job.error_code, job.error_message) : null,
      created_at: job.created_at,
      updated_at: job.updated_at,
      _sort_key: computeSortKey(group, job.started_at, job.created_at, job.updated_at),
    });
  }

  for (const task of unlinkedTasks) {
    if (!task.owner_member_id) continue;
    const group = taskGroupForStatus(task.status);
    const notes = docsByTaskId.get(task.id) ?? [];
    cards.push({
      card_type: "task",
      project_id: task.project_id,
      section: group === "waiting" ? "working" : group,
      card_key: task.id,
      member_id: task.owner_member_id,
      group,
      title: task.title,
      status: task.status,
      canonical_status: group,
      status_label: taskStatusLabel(task.status),
      current_stage: null,
      estimated_sec: task.estimated_sec,
      started_at: task.started_at,
      ended_at: task.ended_at,
      actual_sec: task.actual_sec,
      elapsed_sec: null,
      baton: null,
      conversation_id: task.linked_conversation_id,
      message_id: null,
      linked_tasks: [{ id: task.id, title: task.title, status: task.status }],
      execution_session: null,
      related_notes: notes,
      error: null,
      created_at: task.created_at,
      updated_at: task.updated_at,
      _sort_key: computeSortKey(group, task.started_at, task.created_at, task.updated_at),
    });
  }

  for (const row of (casesRes?.results ?? []) as CaseRow[]) {
    const section = row.state === "cancelled" ? "completed" : row.state;
    const group: BoardGroupKey =
      section === "review" || section === "stopped" ? "awaiting_action" : section;
    const labels = {
      awaiting_action: "判断・回答待ち",
      failed: "失敗",
      stopped: "停止",
      review: "レビュー待ち",
      working: "進行中",
      completed: "完了",
      cancelled: "中止",
    };
    cards.push({
      card_type: "case",
      card_key: row.id,
      member_id: row.member_id,
      project_id: row.project_id,
      group,
      section,
      title: row.title,
      status: row.state,
      canonical_status: row.state,
      status_label: labels[row.state],
      current_stage: null,
      case_info: {
        waiting_on: row.waiting_on,
        condition_kind: row.condition_kind,
        condition_text: row.condition_text,
        job_id: row.job_id,
        revision: row.revision,
      },
      conversation_id: row.conversation_id,
      message_id: null,
      linked_tasks: [],
      related_notes: [],
      baton: null,
      error: null,
      estimated_sec: null,
      started_at: null,
      ended_at: null,
      actual_sec: null,
      elapsed_sec: null,
      execution_session: null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      _sort_key: computeSortKey(group, null, row.created_at, row.updated_at),
    });
  }
  return cards;
}

export function registerBoardRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: BoardRouteOptions = {},
): void {
  // 1. プロジェクトボード全体取得
  registerCaseRoutes(app, now);
  const board = async (c: Context<AppEnv>) => {
    const db = c.env.APP_DB;
    const projectId = c.req.param("projectId") ?? null;
    const appUserId = c.get("appUserId");

    const project =
      projectId === null
        ? { id: "@all", name: "全案件", status: "active" }
        : await getProject(db, projectId);
    if (!project) return c.json({ error: "not_found" }, 404);

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const historyCutoffIso = new Date(
      nowMs - HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const [assignmentsRes, commanderRes, heartbeatRes, allCards] = await Promise.all([
      (projectId === null
        ? db.prepare("SELECT * FROM project_members ORDER BY is_active DESC,sort_order,id")
        : db.prepare("SELECT * FROM project_members WHERE project_id = ?").bind(projectId)
      ).all<AssignmentRow>(),
      db
        .prepare(
          "SELECT id, display_name, commander_level, commander_exp FROM app_users WHERE id = ?",
        )
        .bind(appUserId)
        .first<CommanderRow>(),
      db
        .prepare(
          `SELECT runner_id, host_label, boot_id, ws_connected, active_jobs_count, last_heartbeat_at
           FROM runner_heartbeats
           ORDER BY last_heartbeat_at DESC, runner_id ASC
           LIMIT 1`,
        )
        .first<RunnerHeartbeatRow>(),
      buildProjectCards(db, projectId, nowMs),
    ]);

    const assignmentsByMember = new Map<string, AssignmentRow>();
    const candidateMemberIds = new Set<string>();
    for (const a of assignmentsRes.results) {
      if (!assignmentsByMember.has(a.member_id)) assignmentsByMember.set(a.member_id, a);
      candidateMemberIds.add(a.member_id);
    }

    const cardsByMember = new Map<string, BoardCard[]>();
    for (const card of allCards) {
      if (!card.member_id) continue;
      candidateMemberIds.add(card.member_id);
      const list = cardsByMember.get(card.member_id);
      if (list) list.push(card);
      else cardsByMember.set(card.member_id, [card]);
    }

    const memberMap = new Map<string, MemberRow>();
    const providerMap = new Map<string, ProviderRow>();
    const modelsByProvider = new Map<string, ModelRow[]>();

    if (candidateMemberIds.size > 0) {
      const membersRes = await db
        .prepare(`SELECT * FROM ai_members WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify([...candidateMemberIds]))
        .all<MemberRow>();
      const providerIds = new Set<string>();
      for (const m of membersRes.results) {
        memberMap.set(m.id, m);
        providerIds.add(m.provider_id);
      }

      if (providerIds.size > 0) {
        const providerIdsJson = JSON.stringify([...providerIds]);
        const [provRes, modelRes] = await db.batch([
          db
            .prepare(
              `SELECT id, display_name, supports_model_selection,
                      supports_effort_selection, supports_custom_prompt
               FROM ai_providers WHERE id IN (SELECT value FROM json_each(?))`,
            )
            .bind(providerIdsJson),
          db
            .prepare(
              `SELECT provider_id, model_slug, is_default, is_enabled, allowed_efforts_json
               FROM ai_provider_models WHERE provider_id IN (SELECT value FROM json_each(?))`,
            )
            .bind(providerIdsJson),
        ]);
        for (const p of (provRes?.results ?? []) as ProviderRow[]) {
          providerMap.set(p.id, p);
        }
        for (const m of (modelRes?.results ?? []) as ModelRow[]) {
          const list = modelsByProvider.get(m.provider_id);
          if (list) list.push(m);
          else modelsByProvider.set(m.provider_id, [m]);
        }
      }
    }

    // 列分類と並び順（B8 §2.1）：
    // 1. 有効配属かつ未アーカイブのメンバー：sort_order ASC, assignment.id ASC（カード0件でも表示）
    // 2. 履歴列（無効配属／アーカイブ済み／配属なし）：表示対象カードが1件以上ある場合のみ表示。
    //    配属行ありを sort_order ASC, assignment.id ASC で先、配属行なしを member.id ASC で最後尾。
    const activeEntries: Array<{ member: MemberRow; assignment: AssignmentRow }> = [];
    const historyEntries: Array<{ member: MemberRow; assignment: AssignmentRow | null }> = [];

    for (const member of memberMap.values()) {
      const assignment = assignmentsByMember.get(member.id) ?? null;
      const memberCards = cardsByMember.get(member.id) ?? [];
      if (assignment !== null && assignment.is_active === 1 && member.is_archived === 0) {
        activeEntries.push({ member, assignment });
      } else if (memberCards.length > 0) {
        historyEntries.push({ member, assignment });
      }
    }

    activeEntries.sort((a, b) => {
      if (a.assignment.sort_order !== b.assignment.sort_order) {
        return a.assignment.sort_order - b.assignment.sort_order;
      }
      return a.assignment.id < b.assignment.id ? -1 : a.assignment.id > b.assignment.id ? 1 : 0;
    });

    historyEntries.sort((a, b) => {
      if (a.assignment !== null && b.assignment !== null) {
        if (a.assignment.sort_order !== b.assignment.sort_order) {
          return a.assignment.sort_order - b.assignment.sort_order;
        }
        return a.assignment.id < b.assignment.id ? -1 : a.assignment.id > b.assignment.id ? 1 : 0;
      }
      if (a.assignment !== null) return -1;
      if (b.assignment !== null) return 1;
      return a.member.id < b.member.id ? -1 : a.member.id > b.member.id ? 1 : 0;
    });

    const orderedEntries: Array<{
      member: MemberRow;
      assignment: AssignmentRow | null;
      isHistory: boolean;
    }> = [
      ...activeEntries.map((e) => ({ ...e, isHistory: false })),
      ...historyEntries.map((e) => ({ ...e, isHistory: true })),
    ];

    const projects = await (projectId === null
      ? db.prepare("SELECT id,name FROM projects")
      : db.prepare("SELECT id,name FROM projects WHERE id=?").bind(projectId)
    ).all<{ id: string; name: string }>();
    const labels = new Map(projects.results.map((row) => [row.id, row.name]));
    // Seat activity and case status are independent; expose no unrelated job id or content.
    const busy = await db
      .prepare(
        "SELECT target_member_id AS member_id,count(*) AS n,min(started_at) AS started_at FROM ai_jobs WHERE status IN ('running','handoff') GROUP BY target_member_id",
      )
      .all<{ member_id: string; n: number; started_at: string | null }>();
    const seats = new Map(busy.results.map((x) => [x.member_id, x]));
    const seat = (id: string | null) => {
      const value = id ? seats.get(id) : undefined;
      return { active: !!value, started_at: value?.n === 1 ? value.started_at : null };
    };
    const buckets = Object.fromEntries(sections.map((key) => [key, []])) as unknown as Record<
      Section,
      BoardCard[]
    >;
    for (const card of allCards) buckets[card.section].push(card);
    const u32 = sections.map((section) => ({
      section,
      cards: buckets[section]
        .sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            a.card_type.localeCompare(b.card_type) ||
            a.card_key.localeCompare(b.card_key),
        )
        .map((card) => ({
          ...stripSortKey(card),
          seat: seat(card.member_id),
          project_name: card.project_id ? (labels.get(card.project_id) ?? null) : null,
          member_name: card.member_id ? (memberMap.get(card.member_id)?.name ?? null) : null,
        })),
    }));
    const needsAction = (card: BoardCard) => needsAttention(card.section);
    const actionRequiredTotal = allCards.filter(needsAction).length;
    const globalCount =
      projectId === null
        ? actionRequiredTotal
        : (
            await db
              .prepare(
                "SELECT (SELECT count(*) FROM ai_jobs WHERE status IN (SELECT value FROM json_each(?))) + (SELECT count(*) FROM board_cases WHERE state IN (SELECT value FROM json_each(?))) AS n",
              )
              .bind(
                JSON.stringify(jobStates.filter((s) => needsAttention(jobSection(s)))),
                JSON.stringify(sections.filter(needsAttention)),
              )
              .first<{ n: number }>()
          )?.n;
    const columns = await Promise.all(
      orderedEntries.map(async ({ member, assignment, isHistory }) => {
        const provider = providerMap.get(member.provider_id);
        const models = modelsByProvider.get(member.provider_id) ?? [];
        const effective = provider
          ? await resolveEffectiveSettings(
              provider,
              models,
              member,
              projectId === null ? null : assignment,
            )
          : null;

        const effectiveSettings: { model?: string | null; effort?: string | null } = {};
        if (provider && effective) {
          if (provider.supports_model_selection === 1) {
            effectiveSettings.model = effective.model;
          }
          if (provider.supports_effort_selection === 1) {
            effectiveSettings.effort = effective.effort;
          }
        }

        const memberCards = cardsByMember.get(member.id) ?? [];
        const grouped: Record<BoardGroupKey, BoardCard[]> = {
          awaiting_action: [],
          failed: [],
          working: [],
          waiting: [],
          completed: [],
        };
        for (const card of memberCards) {
          // Existing Android columns retain the legacy job/task DTO contract.
          if (card.card_type !== "case") grouped[card.group].push(card);
        }

        const columnActionRequired = memberCards.filter(needsAction).length;

        const groupsResponse: Record<
          BoardGroupKey,
          {
            cards: SerializedBoardCard[];
            total_count: number;
            omitted_count: number;
            has_more: boolean;
            next_cursor: string | null;
            window_days?: number;
            older_count?: number;
          }
        > = {} as never;

        for (const groupKey of BOARD_GROUPS) {
          const allInGroup = grouped[groupKey];
          allInGroup.sort((a, b) => compareCards(groupKey, a, b));

          const visible = allInGroup.slice(0, INITIAL_GROUP_LIMIT);
          const omittedCount = allInGroup.length - visible.length;
          const hasMore = omittedCount > 0;
          const lastVisible = visible.at(-1);
          groupsResponse[groupKey] = {
            cards: visible.map(stripSortKey),
            total_count: allInGroup.length,
            omitted_count: omittedCount,
            has_more: hasMore,
            next_cursor:
              hasMore && lastVisible
                ? encodeCursor({ sort_key: lastVisible._sort_key, card_id: lastVisible.card_key })
                : null,
            // Metadata for the separate legacy history view, never a page predicate.
            ...(groupKey === "completed" && {
              window_days: HISTORY_WINDOW_DAYS,
              older_count: allInGroup.reduce(
                (n, card) => n + Number(card.updated_at < historyCutoffIso),
                0,
              ),
            }),
          };
        }

        return {
          member_id: member.id,
          name: member.name,
          role_title: member.role_title,
          connection_label: provider?.display_name?.trim() || null,
          is_history_column: isHistory,
          is_active_assignment: assignment?.is_active === 1,
          is_archived: member.is_archived === 1,
          sort_order: assignment?.sort_order ?? null,
          effective_settings: effectiveSettings,
          growth: {
            rpg_level: member.rpg_level,
            rpg_exp: member.rpg_exp,
            rpg_frame_tier: member.rpg_frame_tier,
            total_active_sec: member.total_active_sec,
            completed_tasks_count: member.completed_tasks_count,
            created_docs_count: member.created_docs_count,
          },
          action_required_count: columnActionRequired,
          groups: groupsResponse,
        };
      }),
    );

    const runnerIndicator = (() => {
      if (!heartbeatRes) {
        return {
          status: "unavailable" as const,
          label: "取得不可",
          runner_id: null,
          last_heartbeat_at: null,
          age_sec: null,
          online_window_sec: ONLINE_WINDOW_SEC,
        };
      }
      const ageMs = Math.max(0, nowMs - Date.parse(heartbeatRes.last_heartbeat_at));
      const ageSec = Math.floor(ageMs / 1000);
      const online = ageMs <= ONLINE_WINDOW_SEC * 1000;
      return {
        status: online ? ("online" as const) : ("offline" as const),
        label: online ? "接続中" : "期限切れでオフライン",
        runner_id: heartbeatRes.runner_id,
        last_heartbeat_at: heartbeatRes.last_heartbeat_at,
        age_sec: ageSec,
        online_window_sec: ONLINE_WINDOW_SEC,
      };
    })();

    return c.json({
      project: {
        id: project.id,
        name: project.name,
        status: project.status,
      },
      generated_at: nowIso,
      action_required_total: actionRequiredTotal,
      all_action_required_total: globalCount,
      sections: u32,
      commander: commanderRes
        ? {
            app_user_id: commanderRes.id,
            display_name: commanderRes.display_name,
            commander_level: commanderRes.commander_level,
            commander_exp: commanderRes.commander_exp,
          }
        : null,
      runner_indicator: runnerIndicator,
      columns,
    });
  };
  app.get("/api/v1/projects/:projectId/board", board);
  app.get("/api/v1/board", board);

  // 2. グループの続き取得（キーセットカーソル。完了グループの7日より前も同一経路で取得可能）
  app.get("/api/v1/projects/:projectId/board/cards", async (c) => {
    const db = c.env.APP_DB;
    const projectId = c.req.param("projectId");

    const project = await getProject(db, projectId);
    if (!project) return c.json({ error: "not_found" }, 404);

    const memberId = c.req.query("member_id");
    if (!memberId || memberId.trim().length === 0) {
      return invalid("member_id", "required");
    }
    const groupRaw = c.req.query("group");
    if (!groupRaw || !(BOARD_GROUPS as readonly string[]).includes(groupRaw)) {
      return invalid("group", "invalid_board_group");
    }
    const group = groupRaw as BoardGroupKey;

    const cursorRaw = c.req.query("cursor");
    let cursor: KeysetCursor | null = null;
    if (cursorRaw !== undefined && cursorRaw.length > 0) {
      cursor = decodeCursor(cursorRaw);
      if (!cursor) {
        return invalid("cursor", "invalid_cursor");
      }
    }

    const limitRaw = c.req.query("limit");
    let limit = INITIAL_GROUP_LIMIT;
    if (limitRaw !== undefined && limitRaw.length > 0) {
      const parsed = Number(limitRaw);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CARDS_LIMIT) {
        return invalid("limit", "expected_integer_1_to_100");
      }
      limit = parsed;
    }

    const nowMs = now();
    const memberCards = await buildProjectCards(db, projectId, nowMs, memberId);
    const inGroup = memberCards.filter((card) => card.card_type !== "case" && card.group === group);
    inGroup.sort((a, b) => compareCards(group, a, b));

    const afterCursor = cursor
      ? inGroup.filter((card) => passesCursor(group, card, cursor))
      : inGroup;

    const page = afterCursor.slice(0, limit);
    const hasMore = afterCursor.length > limit;
    const last = page.at(-1);

    return c.json({
      member_id: memberId,
      group,
      cards: page.map(stripSortKey),
      has_more: hasMore,
      next_cursor:
        hasMore && last ? encodeCursor({ sort_key: last._sort_key, card_id: last.card_key }) : null,
    });
  });
}
