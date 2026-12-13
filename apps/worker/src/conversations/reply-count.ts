import type { GenerationGuard } from "../jobs/shared";

/**
 * スレッド会話への対象メッセージの新規 INSERT と同一バッチで reply_count を 1 加算する文を組み立てる。
 * 対象：
 * - user / accepted
 * - ai_member / completed
 * - ai_member / cancelled（正常中断の途中本文）
 * 状態到達記録（system）は数えない。
 * バッチのガード条件と対象メッセージ行の存在・種別・状態の両方を条件にし、
 * 新規 INSERT が成立した場合にのみ thread 会話の reply_count を 1 増やす。
 */
export function incrementThreadReplyCountStatement(
  db: D1Database,
  {
    conversationId,
    messageId,
    guard,
  }: {
    conversationId: string;
    messageId: string;
    guard: GenerationGuard;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE conversations
       SET reply_count = reply_count + 1
       WHERE id = ?
         AND scope_type = 'thread'
         AND (${guard.sql})
         AND EXISTS (
           SELECT 1 FROM messages m
           WHERE m.id = ?
             AND m.conversation_id = conversations.id
             AND (
               (m.sender_type = 'user' AND m.delivery_status = 'accepted')
               OR (m.sender_type = 'ai_member' AND m.delivery_status IN ('completed', 'cancelled'))
             )
         )`,
    )
    .bind(conversationId, ...guard.binds, messageId);
}
