import { type RefObject, useLayoutEffect, useRef } from "react";
import { Button } from "../components/ui/button";
import { reach } from "./landing";
import type { ConversationSyncSessionState } from "./sync-session";
import type { CompletedJobNotice } from "./types";

// 本文未着時は起点に代替。実在しない行や失敗した移動では通知を消さない。
export function useNoticeJump(
  session: ConversationSyncSessionState,
  list: RefObject<HTMLElement | null>,
) {
  const current = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => current.current?.abort(), []);
  return async (notice: CompletedJobNotice) => {
    current.current?.abort();
    const owner = new AbortController();
    current.current = owner;
    const result = session.displayState.rows.find(
      (r) =>
        r.kind === "confirmed" &&
        r.message_id === notice.resultMessageId &&
        r.has_body &&
        r.display_category !== "system_status_notice",
    );
    const messageId = result?.message_id ?? notice.messageId;
    const ok = await reach(
      list.current,
      {
        id: notice.conversationId,
        kind: "confirmed",
        messageId,
      },
      owner.signal,
    );
    if (ok && !owner.signal.aborted) session.dismissCompletedNotice(notice.jobId);
  };
}

export function SyncTools({ session }: { readonly session: ConversationSyncSessionState }) {
  if (!session.pendingBodies && !session.pendingOperations.size) return null;
  return (
    <div className="flex items-center gap-2 px-3 py-1 text-xs">
      {session.pendingBodies ? (session.bodyReadActive ? "本文を同期中" : "本文未取得") : null}
      {session.pendingOperations.size ? "操作結果が未確認です" : null}
      <Button
        variant="outline"
        size="sm"
        disabled={session.isSyncing}
        onClick={() => void session.syncNow()}
      >
        最新の状態を再取得
      </Button>
    </div>
  );
}
