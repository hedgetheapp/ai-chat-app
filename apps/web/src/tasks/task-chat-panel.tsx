// Navigation is supplied by the owning route. It must not approve items or send a request.
// Only a complete, authorized current snapshot can supply a numeric total.
export type TaskChatNavigation = {
  approvals: { complete: true; ids: readonly string[] } | null;
  openChat: () => void;
};
export function pendingCount(snapshot: TaskChatNavigation["approvals"] | undefined): number | null {
  if (!snapshot?.complete || snapshot.ids.some((v) => !v.trim())) return null;
  return new Set(snapshot.ids).size;
}
export function ApprovalPanel({ chat }: { chat?: TaskChatNavigation | undefined }) {
  const n = pendingCount(chat?.approvals);
  return (
    <aside className="t25-pending" aria-label="AIからの承認待ち">
      <h2>AIからの承認待ち（予定とは分離）</h2>
      <p role="status">
        {n === null ? "承認待ち件数は未確認です" : "承認待ちが " + n + "件 あります"}
      </p>
      <p>タスクシュートへは自動追加されません。</p>
      {chat ? (
        <button type="button" className="t25-control t25-primary" onClick={chat.openChat}>
          チャットで確認する
        </button>
      ) : (
        <p>承認待ちは依頼元のチャットで確認してください。</p>
      )}
    </aside>
  );
}
