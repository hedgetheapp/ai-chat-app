import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import type { AssignmentRow, RouteOptions as SettingsRouteOptions } from "../settings/members";
import {
  asInput,
  newId as generateId,
  getMember,
  invalid,
  optionalString,
  readConnection,
  readInput,
} from "../settings/members";
import { getProject } from "../settings/projects";
import { resolveEffectiveSettings } from "../settings/resolve";
import { getJobCommitHandler } from "./registry";
import { nextUpdatedAtSql } from "./shared";

export type RouteOptions = SettingsRouteOptions & {
  newId?: (timestampMs: number) => string;
};

type Sequence = {
  server_seq: number;
  turn_seq: number;
};

type Ack = Sequence & {
  ack: true;
  message_id: string;
  job_ids: string[];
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
    if (recipients.length !== 1) {
      return invalid("recipients", "phase1_single_recipient");
    }
    const recipient = asInput(recipients[0], "recipients[0]");
    const memberId = nonemptyString(recipient.member_id, "recipients[0].member_id");
    const jobType = optionalString(input, "job_type") ?? "chat_reply";
    const handler = getJobCommitHandler(jobType);
    if (!handler) {
      return c.json({ error: "job_type_not_integrated" }, 400);
    }

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const conversationId = c.req.param("conversationId");
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        conversation_id: conversationId,
        content_md: content,
        job_type: jobType,
        recipients: [memberId],
      }),
    );

    const existing = await getOperation(db, appUserId, messageId);
    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    const conversation = await db
      .prepare("SELECT project_id FROM conversations WHERE id = ?")
      .bind(conversationId)
      .first<{ project_id: string | null }>();
    if (!conversation) {
      return c.json({ error: "not_found" }, 404);
    }
    const projectId = conversation.project_id;
    if (projectId !== null) {
      const project = await getProject(db, projectId);
      if (project?.status === "archived") {
        return c.json({ error: "project_archived" }, 409);
      }
    }

    const member = await getMember(db, memberId);
    if (!member) {
      return c.json({ error: "member_not_nominatable", reason: "member_not_found" }, 409);
    }
    if (member.is_archived !== 0) {
      return c.json({ error: "member_not_nominatable", reason: "member_archived" }, 409);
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
        return c.json({ error: "member_not_nominatable", reason: "assignment_inactive" }, 409);
      }
    }

    const connection = await readConnection(db, member.provider_id);
    if (connection?.provider.is_enabled !== 1) {
      return c.json({ error: "member_not_nominatable", reason: "provider_disabled" }, 409);
    }
    const { provider, models } = connection;
    const effective = await resolveEffectiveSettings(provider, models, member, assignment);
    if (effective.adjustments.length > 0) {
      return c.json(
        { error: "settings_require_adjustment", adjustments: effective.adjustments },
        409,
      );
    }

    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const jobId = newId(timestampMs);
    const { retry_policy, max_attempts } = handler.defaults;

    try {
      await db.batch([
        db
          .prepare(
            `UPDATE conversations
             SET last_server_seq = last_server_seq + 1,
                 last_turn_seq = last_turn_seq + 1,
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ?`,
          )
          .bind(nowIso, conversationId),
        db
          .prepare(
            `INSERT INTO messages (
               id, conversation_id, project_id, server_seq, turn_seq,
               sender_type, content_md, delivery_status, created_at, updated_at
             ) VALUES (
               ?, ?, ?,
               (SELECT last_server_seq FROM conversations WHERE id = ?),
               (SELECT last_turn_seq FROM conversations WHERE id = ?),
               'user', ?, 'accepted', ?, ?
             )`,
          )
          .bind(
            messageId,
            conversationId,
            projectId,
            conversationId,
            conversationId,
            content,
            nowIso,
            nowIso,
          ),
        db
          .prepare(
            `INSERT INTO ai_jobs (
               id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
               target_member_id, provider_id, effective_model, effective_effort,
               effective_custom_prompt, effective_config_hash, job_type, status,
               retry_policy, max_attempts, created_at, updated_at
             ) VALUES (
               ?, ?, ?, ?, ?, (SELECT last_turn_seq FROM conversations WHERE id = ?),
               ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?
             )`,
          )
          .bind(
            jobId,
            messageId,
            projectId,
            conversationId,
            messageId,
            conversationId,
            memberId,
            provider.id,
            effective.model,
            effective.effort,
            effective.custom_prompt,
            effective.config_hash,
            jobType,
            retry_policy,
            max_attempts,
            nowIso,
            nowIso,
          ),
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, m.id, 'post_message', ?,
                    json_object(
                      'ack', json('true'), 'message_id', m.id, 'job_ids', json_array(?),
                      'server_seq', m.server_seq, 'turn_seq', m.turn_seq
                    ),
                    ?
             FROM messages AS m WHERE m.id = ?`,
          )
          .bind(appUserId, fingerprint, jobId, nowIso, messageId),
      ]);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const winner = await getOperation(db, appUserId, messageId);
        if (winner) {
          return replayOperation(winner, fingerprint);
        }
      }
      throw error;
    }

    // 並行投稿が会話カウンターを進めても、この投稿に確定した連番を返す。
    const sequence = await db
      .prepare(
        `SELECT m.server_seq, m.turn_seq
         FROM conversations AS c JOIN messages AS m ON m.conversation_id = c.id
         WHERE c.id = ? AND m.id = ?`,
      )
      .bind(conversationId, messageId)
      .first<Sequence>();
    if (!sequence) {
      throw new Error("Accepted message sequence is missing");
    }

    const ack: Ack = { ack: true, message_id: messageId, job_ids: [jobId], ...sequence };
    return c.json(ack, 200);
  });
}
