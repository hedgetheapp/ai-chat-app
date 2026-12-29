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
import { enqueueSeatEvent } from "../seat-events/outbox";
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
    const fingerprint = await defaultWebCryptoSha256Hex(JSON.stringify(fingerprintInput));

    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    const handler = getJobCommitHandler(jobType);
    if (!handler) {
      return c.json({ error: "job_type_not_integrated" }, 400);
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
    const guards = checkeds.map(acceptanceGuard);
    const guardAll = {
      sql: `${guards.map((guard) => guard.sql).join(" AND ")} AND ${conversationGuardSql}`,
      binds: [...guards.flatMap((guard) => guard.binds), conversationId],
    };
    function guardFor(snapshot: AcceptanceSnapshot) {
      const guard = acceptanceGuard(snapshot);
      return {
        sql: `${guard.sql} AND ${conversationGuardSql} AND EXISTS (SELECT 1 FROM messages AS m_guard WHERE m_guard.id = ?)`,
        binds: [...guard.binds, conversationId, messageId],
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

    let insertedOperation: boolean;
    try {
      const results = await db.batch([
        db
          .prepare(
            `UPDATE conversations
             SET last_server_seq = last_server_seq + 1,
                 last_turn_seq = last_turn_seq + 1,
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ? AND ${guardAll.sql}`,
          )
          .bind(nowIso, conversationId, ...guardAll.binds),
        db
          .prepare(
            `INSERT INTO messages (
               id, conversation_id, project_id, server_seq, turn_seq,
               sender_type, content_md, delivery_status, structured_actions_json,
               created_at, updated_at
             )
             SELECT ?, ?, ?, last_server_seq, last_turn_seq, 'user', ?, 'accepted', ?, ?, ?
             FROM conversations WHERE id = ? AND ${guardAll.sql}`,
          )
          .bind(
            messageId,
            conversationId,
            projectId,
            content,
            structuredActionsJson,
            nowIso,
            nowIso,
            conversationId,
            ...guardAll.binds,
          ),
        incrementThreadReplyCountStatement(db, {
          conversationId,
          messageId,
          guard: guardAll,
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
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, m.id, 'post_message', ?,
                    json_object(
                      'ack', json('true'), 'message_id', m.id,
                      'job_ids', json_array(${jobIds.map(() => "?").join(", ")}),
                      'server_seq', m.server_seq, 'turn_seq', m.turn_seq
                    ),
                    ?
             FROM messages AS m WHERE m.id = ? AND ${guardAll.sql}`,
          )
          .bind(appUserId, fingerprint, ...jobIds, nowIso, messageId, ...guardAll.binds),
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

    // EV-1a: 議席（dots 接続）へ配る配属イベントを outbox へ積む。
    // ai_jobs の INSERT が実際に行を入れた時だけ積む（insertedOperation）。
    // generation は作成された job 行から読み戻す。request_sha256 は依頼本文
    // （この受付で messages.content_md として保存した content）の SHA-256 とする
    // （2026-12-26 配線時判断。ai_jobs に相当列が無く、受付 fingerprint は読み口に
    // 露出しないため。受け手は読み口で取得した origin メッセージの content_md を
    // ハッシュして照合できる）。
    for (const [index, checked] of checkeds.entries()) {
      if (!insertedOperation || checked.provider.provider_key !== "dots") continue;
      const jobId = jobIds[index]!;
      const createdJob = await db
        .prepare("SELECT attempt_generation FROM ai_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ attempt_generation: number }>();
      if (createdJob !== null) {
        await enqueueSeatEvent(db, {
          jobId,
          generation: createdJob.attempt_generation,
          requestSha256: await defaultWebCryptoSha256Hex(content),
          kind: "job_assigned",
          memberId: memberIds[index]!,
          now: nowIso,
        });
      }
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
