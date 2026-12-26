import type { WorkerEnv } from "../env";
import { notifyConversationChanged } from "../web-sync-notify";

/**
 * 通知対象の会話 ID を並べる（S3b の発火点で共通）。
 * 対象がスレッド子会話の時は親会話の ID も含める（親側の一覧・返信数も変わるため）。
 */
async function conversationNotifyTargets(
  db: D1Database,
  conversationIds: readonly string[],
): Promise<string[]> {
  const targets: string[] = [];
  for (const conversationId of new Set(conversationIds)) {
    if (conversationId.length === 0) continue;
    targets.push(conversationId);
    const parent = await parentConversationId(db, conversationId);
    if (parent !== null && parent !== conversationId) targets.push(parent);
  }
  return targets;
}

async function parentConversationId(
  db: D1Database,
  conversationId: string,
): Promise<string | null> {
  try {
    const row = await db
      .prepare("SELECT parent_conversation_id FROM conversations WHERE id = ?")
      .bind(conversationId)
      .first<{ parent_conversation_id: string | null }>();
    const parent = row?.parent_conversation_id;
    return typeof parent === "string" && parent.length > 0 ? parent : null;
  } catch {
    // 親の解決に失敗しても、対象の会話そのものへの通知は落とさない。
    return null;
  }
}

/**
 * 確定した会話の変化を通知する（S3b）。対象がスレッド子会話の時は親も含める。
 *
 * 呼び出し側は、対象の D1 書き込みが成功し、かつ変更が実際に適用されたことを
 * 既存の判別子（最終文の meta.changes など）で確認できた後だけ、バッチ単位で1回呼ぶ。
 * 再試行で変更が無かった経路では呼ばない。
 * env が届かない経路では何もしない。
 */
export async function notifyConversationTargets(
  env: WorkerEnv | undefined,
  db: D1Database,
  conversationIds: readonly string[],
): Promise<void> {
  try {
    if (!env) return;
    const targets = await conversationNotifyTargets(db, conversationIds);
    if (targets.length === 0) return;
    await notifyConversationChanged(env, targets);
  } catch {
    // 通知の失敗は、確定済みの書き込みの成否へ波及させない。
  }
}
