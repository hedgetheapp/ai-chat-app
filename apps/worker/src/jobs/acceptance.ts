import {
  defaultWebCryptoSha256Hex,
  resolveTokyoDate,
  ScheduledDateSchema,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { incrementThreadReplyCountStatement } from "../conversations/reply-count";
import type { AppEnv } from "../env";
import type { BudgetTracker } from "../observability/budget";
import { notifyJobQueued } from "../runner-hub";
import type { AssignmentRow, RouteOptions as SettingsRouteOptions } from "../settings/members";
import {
  asInput,
  newId as generateId,
  getMember,
  getMemberRolePrompt,
  invalid,
  optionalString,
  readConnection,
  readInput,
} from "../settings/members";
import { getProject } from "../settings/projects";
import { resolveEffectiveSettings } from "../settings/resolve";
import { parseTaskOrganizeRequest } from "../tasks/organize-proposal";
import { notifyConversationChanged } from "../web-sync-notify";
import { getJobCommitHandler } from "./registry";
import { nextUpdatedAtSql, resolveNotifyConversationIds } from "./shared";

export type RouteOptions = SettingsRouteOptions & {
  newId?: (timestampMs: number) => string;
  budget?: BudgetTracker;
};

type SavedOperation = {
  request_fingerprint: string;
  response_json: string;
};

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value;
}

function getOperation(
  db: D1Database,
  appUserId: string,
  messageId: string,
): Promise<SavedOperation | null> {
  return db
    .prepare(
      `SELECT request_fingerprint, response_json FROM operations
       WHERE app_user_id = ? AND operation_id = ?`,
    )
    .bind(appUserId, messageId)
    .first<SavedOperation>();
}

function replayOperation(operation: SavedOperation, fingerprint: string): Response {
  if (operation.request_fingerprint !== fingerprint) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  return new Response(operation.response_json, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error.message)
  );
}

export async function checkMemberAcceptance(
  db: D1Database,
  projectId: string | null,
  memberId: string,
) {
  let projectStatus: string | null = null;
  if (projectId !== null) {
    const project = await getProject(db, projectId);
    if (!project) {
      return Response.json({ error: "project_not_found" }, { status: 404 });
    }
    projectStatus = project.status;
    if (projectStatus === "archived") {
      return Response.json({ error: "project_archived" }, { status: 409 });
    }
  }

  const member = await getMember(db, memberId);
  if (!member) {
    return Response.json(
      { error: "member_not_nominatable", reason: "member_not_found" },
      { status: 409 },
    );
  }
  if (member.is_archived !== 0) {
    return Response.json(
      { error: "member_not_nominatable", reason: "member_archived" },
      { status: 409 },
    );
  }

  let assignment: AssignmentRow | null = null;
  if (projectId !== null) {
    assignment = await db
      .prepare(
        `SELECT * FROM project_members
         WHERE project_id = ? AND member_id = ? AND is_active = 1`,
      )
      .bind(projectId, memberId)
      .first<AssignmentRow>();
    if (!assignment) {
      return Response.json(
        { error: "member_not_nominatable", reason: "assignment_inactive" },
        { status: 409 },
      );
    }
  }

  const connection = await readConnection(db, member.provider_id);
  if (connection?.provider.is_enabled !== 1) {
    return Response.json(
      { error: "member_not_nominatable", reason: "provider_disabled" },
      { status: 409 },
    );
  }
  const { provider, models } = connection;
  const effective = await resolveEffectiveSettings(
    provider,
    models,
    { ...member, role_prompt: await getMemberRolePrompt(db, member.role_id) },
    assignment,
  );
  if (effective.adjustments.length > 0) {
    return Response.json(
      { error: "settings_require_adjustment", adjustments: effective.adjustments },
      { status: 409 },
    );
  }

  const requestedModel = assignment?.override_model ?? member.default_model;
  const model =
    effective.model === null
      ? null
      : models.find((candidate) => candidate.model_slug === effective.model);
  if (model === undefined) throw new Error("Resolved model is missing from the connection");

  return {
    projectId,
    projectStatus,
    member,
    assignment,
    provider,
    effective,
    model,
    usesDefaultModel: model !== null && requestedModel === null,
  };
}

async function checkAcceptance(
  db: D1Database,
  conversationId: string,
  memberId: string,
  crossReferenceProjectId?: string,
) {
  const conversation = await db
    .prepare(
      `SELECT c.project_id, c.scope_type, c.is_archived,
              p.is_archived AS parent_is_archived
       FROM conversations c
       LEFT JOIN conversations p ON p.id = c.parent_conversation_id
       WHERE c.id = ?`,
    )
    .bind(conversationId)
    .first<{
      project_id: string | null;
      scope_type: string;
      is_archived: number;
      parent_is_archived: number | null;
    }>();
  if (!conversation) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (
    crossReferenceProjectId !== undefined &&
    !(
      conversation.scope_type === "main" ||
      (conversation.scope_type === "thread" && conversation.project_id === null)
    )
  ) {
    return invalid("cross_reference_project_id", "not_allowed_for_project_conversation");
  }
  if (conversation.is_archived !== 0 || conversation.parent_is_archived === 1) {
    return Response.json({ error: "conversation_archived" }, { status: 409 });
  }
  return checkMemberAcceptance(db, conversation.project_id, memberId);
}

export type AcceptanceSnapshot = Exclude<
  Awaited<ReturnType<typeof checkMemberAcceptance>>,
  Response
>;

export function acceptanceGuard({
  projectId,
  projectStatus,
  member,
  assignment,
  provider,
  model,
  usesDefaultModel,
}: AcceptanceSnapshot) {
  const activeProject =
    projectId === null
      ? ""
      : `AND EXISTS (
           SELECT 1 FROM projects AS p
           WHERE p.id = ? AND p.status = ? AND p.status = 'active'
         )`;
  const activeAssignment = assignment
    ? `AND EXISTS (
         SELECT 1 FROM project_members AS a
         WHERE a.id = ? AND a.project_id = ? AND a.member_id = member.id
           AND a.is_active = 1
           AND a.override_model IS ? AND a.override_effort IS ?
           AND a.override_custom_prompt IS ? AND a.project_prompt_append IS ?
       )`
    : "";
  const enabledModel = model
    ? `AND EXISTS (
         SELECT 1 FROM ai_provider_models AS m
         WHERE m.provider_id = provider.id AND m.model_slug = ?
           AND m.is_enabled = 1 AND m.allowed_efforts_json IS ?
           ${usesDefaultModel ? "AND m.is_default = 1" : ""}
       )`
    : "";
  const uniqueDefault = usesDefaultModel
    ? `AND (
         SELECT COUNT(*) FROM ai_provider_models AS m
         WHERE m.provider_id = provider.id AND m.is_enabled = 1 AND m.is_default = 1
       ) = 1`
    : "";

  return {
    sql: `EXISTS (
      SELECT 1 FROM ai_members AS member
      JOIN ai_providers AS provider ON provider.id = member.provider_id
      WHERE member.id = ? AND member.is_archived = 0
        AND member.provider_id = ? AND provider.is_enabled = 1
        AND member.default_model IS ? AND member.default_effort IS ?
        AND member.default_custom_prompt IS ?
        AND provider.supports_model_selection = ?
        AND provider.supports_effort_selection = ?
        AND provider.supports_custom_prompt = ?
        ${activeProject}
        ${activeAssignment}
        ${enabledModel}
        ${uniqueDefault}
    )`,
    binds: [
      member.id,
      member.provider_id,
      member.default_model,
      member.default_effort,
      member.default_custom_prompt,
      provider.supports_model_selection,
      provider.supports_effort_selection,
      provider.supports_custom_prompt,
      ...(projectId === null ? [] : [projectId, projectStatus]),
      ...(assignment
        ? [
            assignment.id,
            assignment.project_id,
            assignment.override_model,
            assignment.override_effort,
            assignment.override_custom_prompt,
            assignment.project_prompt_append,
          ]
        : []),
      ...(model ? [model.model_slug, model.allowed_efforts_json] : []),
    ],
  };
}

/**
 * U-23 必須2対応：全宛先ガードを D1 のバインド上限（SQL 1文あたり100個）以内に収める圧縮ガード。
 *
 * 従来の acceptanceGuard は宛先ごとに約11〜19個のバインドを使い、その和集合である
 * guardAll を複数文へ埋め込んでいたため、宛先6〜9件でも上限を超えた。
 * ここでは宛先ごとの照合対象フィールド全体を JSON 配列タプル1値へ畳み、
 * 全宛先分を1本の集計クエリ（COUNT(DISTINCT member.id) = 宛先数）で照合する。
 * 宛先あたりのバインドは (member_id, タプル) の2個だけで、モデル行・配属行の
 * 結合条件は保存値そのもの（override ?? default 等）から SQL 内で導出するため追加バインドを使わない。
 * 照合の意味は acceptanceGuard と等価になるよう、既定モデルの一意性もタプル内の
 * 条件付きフィールドとして含める。
 */
type TupleRawField = {
  sql: string;
  value: string | number | null;
  kind: "text" | "int";
};

function encodeTupleField(field: TupleRawField): string | number | null {
  return field.value;
}

function tupleFieldSql(field: TupleRawField): string {
  return field.sql;
}

function snapshotTupleFields(snapshot: AcceptanceSnapshot): TupleRawField[] {
  const { member, assignment, provider, model, usesDefaultModel } = snapshot;
  const hasProject = snapshot.projectId !== null;
  const requestedExpr = hasProject
    ? "COALESCE(a.override_model, member.default_model)"
    : "member.default_model";
  const fields: TupleRawField[] = [
    { sql: "member.provider_id", value: member.provider_id, kind: "text" },
    { sql: "member.default_model", value: member.default_model, kind: "text" },
    { sql: "member.default_effort", value: member.default_effort, kind: "text" },
    { sql: "member.default_custom_prompt", value: member.default_custom_prompt, kind: "text" },
    { sql: "member.is_archived", value: member.is_archived, kind: "int" },
    { sql: "provider.is_enabled", value: provider.is_enabled, kind: "int" },
    {
      sql: "provider.supports_model_selection",
      value: provider.supports_model_selection,
      kind: "int",
    },
    {
      sql: "provider.supports_effort_selection",
      value: provider.supports_effort_selection,
      kind: "int",
    },
    { sql: "provider.supports_custom_prompt", value: provider.supports_custom_prompt, kind: "int" },
  ];
  if (hasProject) {
    if (!assignment) throw new Error("Project acceptance snapshot is missing its assignment");
    fields.push(
      { sql: "a.project_id", value: assignment.project_id, kind: "text" },
      { sql: "a.member_id", value: assignment.member_id, kind: "text" },
      { sql: "a.is_active", value: assignment.is_active, kind: "int" },
      { sql: "a.override_model", value: assignment.override_model, kind: "text" },
      { sql: "a.override_effort", value: assignment.override_effort, kind: "text" },
      { sql: "a.override_custom_prompt", value: assignment.override_custom_prompt, kind: "text" },
      { sql: "a.project_prompt_append", value: assignment.project_prompt_append, kind: "text" },
    );
  }
  fields.push(
    { sql: "m.model_slug", value: model?.model_slug ?? null, kind: "text" },
    { sql: "m.allowed_efforts_json", value: model?.allowed_efforts_json ?? null, kind: "text" },
    { sql: "m.is_enabled", value: model ? model.is_enabled : null, kind: "int" },
    {
      // モデル行が無い場合は -2、明示モデルでは既定フラグを照合対象外（-1）にする
      // （acceptanceGuard が is_default を見るのは既定モデル解決の時だけのため）。
      sql: `(CASE WHEN m.id IS NULL THEN -2 WHEN ${requestedExpr} IS NULL THEN m.is_default ELSE -1 END)`,
      value: model === null ? -2 : usesDefaultModel ? model.is_default : -1,
      kind: "int",
    },
    {
      // 既定モデル解決の時だけ、接続内の有効な既定モデルが1件であることを照合する。
      sql: `(CASE WHEN m.id IS NULL THEN -2 WHEN ${requestedExpr} IS NULL THEN (SELECT COUNT(*) FROM ai_provider_models AS dm WHERE dm.provider_id = provider.id AND dm.is_enabled = 1 AND dm.is_default = 1) ELSE -1 END)`,
      value: model === null ? -2 : usesDefaultModel ? 1 : -1,
      kind: "int",
    },
  );
  return fields;
}

export function compressedAcceptanceGuardAll(
  snapshots: AcceptanceSnapshot[],
  conversationId: string,
): { sql: string; binds: unknown[] } {
  const first = snapshots[0];
  if (!first) throw new Error("compressedAcceptanceGuardAll requires at least one snapshot");
  const hasProject = first.projectId !== null;
  const requestedExpr = hasProject
    ? "COALESCE(a.override_model, member.default_model)"
    : "member.default_model";
  // タプルは json_array(...) で組む。CASE や || の連結を重ねる形は SQLite の
  // 式ツリー深さ上限（100）に当たるため、引数が平らな JSON 配列で表現する。
  // SQLite の json_array 出力（空白なし・null/数値/文字列の区別あり）は
  // JSON.stringify の配列出力と一致する。
  const tupleExpr = `json_array(${snapshotTupleFields(first).map(tupleFieldSql).join(", ")})`;
  const branches: string[] = [];
  const binds: unknown[] = [];
  if (hasProject) binds.push(conversationId);
  for (const snapshot of snapshots) {
    const expected = JSON.stringify(snapshotTupleFields(snapshot).map(encodeTupleField));
    branches.push(`(member.id = ? AND ${tupleExpr} = ?)`);
    binds.push(snapshot.member.id, expected);
  }
  const assignmentJoin = hasProject
    ? `LEFT JOIN project_members AS a
         ON a.member_id = member.id
        AND a.project_id = (SELECT project_id FROM conversations WHERE id = ?)`
    : "";
  const modelJoin = `LEFT JOIN ai_provider_models AS m
       ON m.provider_id = provider.id
      AND provider.supports_model_selection = 1
      AND (m.model_slug = ${requestedExpr}
           OR (${requestedExpr} IS NULL AND m.is_default = 1 AND m.is_enabled = 1))`;
  return {
    sql: `(SELECT COUNT(DISTINCT member.id)
             FROM ai_members AS member
             JOIN ai_providers AS provider ON provider.id = member.provider_id
             ${assignmentJoin}
             ${modelJoin}
             WHERE ${branches.join(" OR ")}) = ${snapshots.length}`,
    binds,
  };
}

export function registerAcceptanceRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, newId = generateId }: RouteOptions = {},
): void {
  app.post("/api/v1/conversations/:conversationId/messages", async (c) => {
    const input = await readInput(c.req.raw);
    const messageId = nonemptyString(input.message_id, "message_id");
    const content = nonemptyString(input.content_md, "content_md");
    const recipients = input.recipients;
    if (!Array.isArray(recipients)) {
      return invalid("recipients", "expected_array");
    }
    const uniqueMemberIds = new Set<string>();
    for (let index = 0; index < recipients.length; index++) {
      const el = asInput(recipients[index], `recipients[${index}]`);
      uniqueMemberIds.add(nonemptyString(el.member_id, `recipients[${index}].member_id`));
    }
    const memberIds: string[] = [...uniqueMemberIds];
    const memberId = memberIds[0];
    if (recipients.length === 0 || memberId === undefined) {
      return invalid("recipients", "expected_nonempty_array");
    }
    if (memberIds.length > 32) {
      return invalid("recipients", "too_many_recipients");
    }
    const jobType = optionalString(input, "job_type") ?? "chat_reply";
    if (memberIds.length > 1 && jobType !== "chat_reply") {
      return invalid("recipients", "multi_recipient_chat_reply_only");
    }
    const rawTargetDate = input.target_date;
    let explicitTargetDate: string | undefined;
    if (jobType !== "task_organize") {
      if (rawTargetDate !== undefined) {
        return invalid("target_date", "only_allowed_for_task_organize");
      }
    } else if (rawTargetDate !== undefined) {
      if (
        typeof rawTargetDate !== "string" ||
        !ScheduledDateSchema.safeParse(rawTargetDate).success
      ) {
        return invalid("target_date", "invalid_scheduled_date");
      }
      explicitTargetDate = rawTargetDate;
    }

    // U-34: 引用元メッセージID（任意）。送信後は messages.quote_message_id に
    // 保存し、履歴・同期で返却する。null は「引用なし」として扱う。
    const rawQuoteMessageId = input.quote_message_id;
    let quoteMessageId: string | undefined;
    if (rawQuoteMessageId !== undefined && rawQuoteMessageId !== null) {
      quoteMessageId = nonemptyString(rawQuoteMessageId, "quote_message_id");
    }

    const rawCrossRefProjectId = input.cross_reference_project_id;
    let crossReferenceProjectId: string | undefined;
    if (rawCrossRefProjectId !== undefined) {
      crossReferenceProjectId = nonemptyString(
        rawCrossRefProjectId,
        "cross_reference_project_id",
      ).trim();
    }

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const conversationId = c.req.param("conversationId");
    const timestampMs = now();

    const existing = await getOperation(db, appUserId, messageId);
    let resolvedTargetDate: string | undefined;
    if (jobType === "task_organize") {
      if (explicitTargetDate !== undefined) {
        resolvedTargetDate = explicitTargetDate;
      } else if (existing) {
        // 再送で target_date が省略された場合は、初回受付時に固定した暦日を使って指紋を照合する。
        const savedMsg = await db
          .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
          .bind(messageId)
          .first<{ structured_actions_json: string | null }>();
        const savedRequest = parseTaskOrganizeRequest(savedMsg?.structured_actions_json ?? null);
        resolvedTargetDate = savedRequest?.target_date ?? resolveTokyoDate(timestampMs);
      } else {
        resolvedTargetDate = resolveTokyoDate(timestampMs);
      }
    }

    const fingerprintInput: Record<string, unknown> =
      jobType === "task_organize"
        ? {
            conversation_id: conversationId,
            content_md: content,
            job_type: jobType,
            recipients: memberIds,
            target_date: resolvedTargetDate,
          }
        : {
            conversation_id: conversationId,
            content_md: content,
            job_type: jobType,
            recipients: memberIds,
          };
    if (crossReferenceProjectId !== undefined) {
      fingerprintInput.cross_reference_project_id = crossReferenceProjectId;
    }
    if (quoteMessageId !== undefined) {
      fingerprintInput.quote_message_id = quoteMessageId;
    }
    const fingerprint = await defaultWebCryptoSha256Hex(JSON.stringify(fingerprintInput));

    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    const handler = getJobCommitHandler(jobType);
    if (!handler) {
      return c.json({ error: "job_type_not_integrated" }, 400);
    }

    // U-34: 引用元は同一会話のメッセージか、スレッド会話の場合は起点
    // メッセージ（親会話側）でなければならない。存在しないIDや無関係な
    // 会話の引用は受付で弾く（黙って落とすと送信後の引用表示が成立しない）。
    if (quoteMessageId !== undefined) {
      const quoteRow = await db
        .prepare(
          `SELECT m.id FROM messages AS m
           WHERE m.id = ? AND (
             m.conversation_id = ?
             OR EXISTS (
               SELECT 1 FROM conversations AS c
               WHERE c.id = ? AND c.scope_type = 'thread'
                 AND (m.id = c.root_message_id OR m.conversation_id = c.parent_conversation_id)
             )
           )`,
        )
        .bind(quoteMessageId, conversationId, conversationId)
        .first<{ id: string }>();
      if (!quoteRow) {
        return invalid("quote_message_id", "not_found_in_conversation");
      }
    }

    async function checkRecipients(): Promise<AcceptanceSnapshot[] | Response> {
      const snapshots: AcceptanceSnapshot[] = [];
      for (const id of memberIds) {
        const checked = await checkAcceptance(db, conversationId, id, crossReferenceProjectId);
        if (checked instanceof Response) {
          const recheckedOp = await getOperation(db, appUserId, messageId);
          if (recheckedOp) {
            return replayOperation(recheckedOp, fingerprint);
          }
          return checked;
        }
        snapshots.push(checked);
      }
      return snapshots;
    }

    const checkeds = await checkRecipients();
    if (checkeds instanceof Response) return checkeds;
    const projectId = checkeds[0]!.projectId;
    const conversationGuardSql = `EXISTS (
        SELECT 1 FROM conversations AS c_guard
        LEFT JOIN conversations AS p_guard ON p_guard.id = c_guard.parent_conversation_id
        WHERE c_guard.id = ? AND c_guard.is_archived = 0
          AND (p_guard.id IS NULL OR p_guard.is_archived = 0)
      )`;
    // U-23 必須2対応：全宛先ガードは圧縮ガード（宛先あたり2バインド）を使い、
    // guardAll を埋め込む文は operations の先行 INSERT 1文だけにする。
    const compressed = compressedAcceptanceGuardAll(checkeds, conversationId);
    const projectGuardSql =
      projectId === null
        ? ""
        : ` AND EXISTS (
              SELECT 1 FROM projects AS p_guard
              WHERE p_guard.id = ? AND p_guard.status = ? AND p_guard.status = 'active'
            )`;
    const guardAll = {
      sql: `${compressed.sql} AND ${conversationGuardSql}${projectGuardSql}`,
      binds: [
        ...compressed.binds,
        conversationId,
        ...(projectId === null ? [] : [projectId, checkeds[0]!.projectStatus]),
      ],
    };
    // U-23 必須1・9対応：batch 内の全 INSERT は「今回の batch が新規に受付を成立させた」
    // ことへ従属させる。その証拠として、batch 先頭で operations 行を仮応答
    // （この呼び出しだけが知る nonce を含む）で先行 INSERT する。
    // 先行リクエストが作った既存メッセージや既存 operations 行では nonce は一致しないため、
    // 競合再送の後続 batch は guardAll が不成立な宛先が混ざっていてもジョブや
    // 配属イベントを追加できない。仮応答は batch 末尾で実応答へ書き換える
    // （batch は原子的で、途中失敗時は仮応答ごと巻き戻る）。
    const pendingResponse = `pending-acceptance:${newId(timestampMs)}:${crypto.randomUUID()}`;
    const batchAcceptanceGuard = {
      sql: `EXISTS (
        SELECT 1 FROM operations AS op_guard
        WHERE op_guard.app_user_id = ? AND op_guard.operation_id = ?
          AND op_guard.request_fingerprint = ? AND op_guard.response_json = ?
      )`,
      binds: [appUserId, messageId, fingerprint, pendingResponse] as unknown[],
    };
    function guardFor(snapshot: AcceptanceSnapshot) {
      const guard = acceptanceGuard(snapshot);
      return {
        sql: `${guard.sql} AND ${conversationGuardSql} AND ${batchAcceptanceGuard.sql}`,
        binds: [...guard.binds, conversationId, ...batchAcceptanceGuard.binds],
      };
    }

    const nowIso = new Date(timestampMs).toISOString();
    const jobIds = memberIds.map(() => newId(timestampMs));
    const { retry_policy, max_attempts } = handler.defaults;
    const structuredActionsJson =
      jobType === "task_organize"
        ? JSON.stringify({
            kind: "task_organize_request",
            target_date: resolvedTargetDate,
            ...(crossReferenceProjectId !== undefined
              ? { cross_reference_project_id: crossReferenceProjectId }
              : {}),
          })
        : crossReferenceProjectId !== undefined
          ? JSON.stringify({
              kind: "chat_request",
              cross_reference_project_id: crossReferenceProjectId,
            })
          : null;

    // EV-1a（必須9対応）：dots 宛の配属イベントも受付 batch に含めるため、
    // request_sha256（依頼本文の SHA-256）は batch 前に計算しておく。
    const seatRequestSha256 = checkeds.some((checked) => checked.provider.provider_key === "dots")
      ? await defaultWebCryptoSha256Hex(content)
      : null;

    let insertedOperation: boolean;
    try {
      const results = await db.batch([
        // 1) 受付の先行 INSERT（仮応答）。全宛先ガード＋既存 operations 不在が条件。
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, ?, 'post_message', ?, ?, ?
             WHERE ${guardAll.sql}
               AND NOT EXISTS (
                 SELECT 1 FROM operations AS op_existing
                 WHERE op_existing.app_user_id = ? AND op_existing.operation_id = ?
               )`,
          )
          .bind(
            appUserId,
            messageId,
            fingerprint,
            pendingResponse,
            nowIso,
            ...guardAll.binds,
            appUserId,
            messageId,
          ),
        db
          .prepare(
            `UPDATE conversations
             SET last_server_seq = last_server_seq + 1,
                 last_turn_seq = last_turn_seq + 1,
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ? AND ${batchAcceptanceGuard.sql}`,
          )
          .bind(nowIso, conversationId, ...batchAcceptanceGuard.binds),
        db
          .prepare(
            `INSERT INTO messages (
               id, conversation_id, project_id, server_seq, turn_seq,
               sender_type, content_md, delivery_status, structured_actions_json,
               quote_message_id, created_at, updated_at
             )
             SELECT ?, ?, ?, last_server_seq, last_turn_seq, 'user', ?, 'accepted', ?, ?, ?, ?
             FROM conversations WHERE id = ? AND ${batchAcceptanceGuard.sql}`,
          )
          .bind(
            messageId,
            conversationId,
            projectId,
            content,
            structuredActionsJson,
            quoteMessageId ?? null,
            nowIso,
            nowIso,
            conversationId,
            ...batchAcceptanceGuard.binds,
          ),
        incrementThreadReplyCountStatement(db, {
          conversationId,
          messageId,
          guard: batchAcceptanceGuard,
        }),
        ...checkeds.map((snapshot, index) => {
          const { member, effective } = snapshot;
          const guard = guardFor(snapshot);
          return db
            .prepare(
              `INSERT INTO ai_jobs (
                 id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
                 target_member_id, provider_id, effective_model, effective_effort,
                 effective_custom_prompt, effective_config_hash, job_type, status,
                 retry_policy, max_attempts, created_at, updated_at
               )
               SELECT ?, ?, ?, ?, ?, last_turn_seq,
                      ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?
               FROM conversations WHERE id = ? AND ${guard.sql}`,
            )
            .bind(
              jobIds[index],
              messageId,
              projectId,
              conversationId,
              messageId,
              memberIds[index],
              member.provider_id,
              effective.model,
              effective.effort,
              effective.custom_prompt,
              effective.config_hash,
              jobType,
              retry_policy,
              max_attempts,
              nowIso,
              nowIso,
              conversationId,
              ...guard.binds,
            );
        }),
        // EV-1a（必須9対応）：dots 宛の配属イベントを受付 batch 内で積む。
        // ジョブ行が今回の batch で作られた場合だけ（nonce ガード＋ジョブ行の存在）、
        // そのジョブの attempt_generation を使って outbox へ1行積む。
        // batch 外の後段書き込みにしないことで、途中失敗によるイベント欠落と
        // 再送での回復不能を防ぐ。request_sha256 は依頼本文の SHA-256
        // （2026-12-26 配線時判断のまま）。
        ...checkeds.flatMap((checked, index) => {
          if (checked.provider.provider_key !== "dots" || seatRequestSha256 === null) return [];
          return [
            db
              .prepare(
                `INSERT OR IGNORE INTO seat_event_outbox (
                   id, event_id, job_id, generation, request_sha256, kind, member_id,
                   status, issued_at
                 )
                 SELECT ?, ?, j.id, j.attempt_generation, ?, 'job_assigned', ?, 'pending', ?
                 FROM ai_jobs AS j
                 WHERE j.id = ? AND ${batchAcceptanceGuard.sql}`,
              )
              .bind(
                crypto.randomUUID(),
                `evt_${crypto.randomUUID()}`,
                seatRequestSha256,
                memberIds[index],
                nowIso,
                jobIds[index],
                ...batchAcceptanceGuard.binds,
              ),
          ];
        }),
        // 末尾）仮応答を実応答へ書き換える。job_ids は今回確定したジョブ行から
        // 挿入順（rowid 順＝宛先順）に組み立てるため、バインド数は宛先数に比例しない
        // （必須2対応）。この UPDATE の成否が「今回の batch の新規受付成立」を示す。
        db
          .prepare(
            `UPDATE operations
             SET response_json = (
               SELECT json_object(
                 'ack', json('true'), 'message_id', m.id,
                 'job_ids', COALESCE(
                   (SELECT json_group_array(j.id)
                    FROM (SELECT id FROM ai_jobs WHERE message_id = m.id ORDER BY rowid) AS j),
                   json('[]')
                 ),
                 'server_seq', m.server_seq, 'turn_seq', m.turn_seq
               )
               FROM messages AS m WHERE m.id = ?
             )
             WHERE app_user_id = ? AND operation_id = ? AND response_json = ?`,
          )
          .bind(messageId, appUserId, messageId, pendingResponse),
      ]);
      insertedOperation = results.at(-1)?.meta.changes === 1;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const winner = await getOperation(db, appUserId, messageId);
        if (winner) {
          return replayOperation(winner, fingerprint);
        }
      }
      throw error;
    }

    const saved = await getOperation(db, appUserId, messageId);
    if (saved) {
      if (insertedOperation) {
        for (const [index, checked] of checkeds.entries()) {
          await notifyJobQueued(c.env, {
            job_id: jobIds[index]!,
            provider_id: checked.member.provider_id,
            queued_at: nowIso,
          });
        }
        // 発言＋ジョブの確定を証拠（operations 行の新規挿入）で確かめてから通知する。
        try {
          await notifyConversationChanged(
            c.env,
            await resolveNotifyConversationIds(db, conversationId),
          );
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      }
      return replayOperation(saved, fingerprint);
    }

    const rechecked = await checkRecipients();
    if (rechecked instanceof Response) return rechecked;
    return c.json({ error: "acceptance_conditions_changed" }, 409);
  });
}
