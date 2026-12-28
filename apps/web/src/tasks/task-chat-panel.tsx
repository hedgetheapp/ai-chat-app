import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { Option } from "./types";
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
export function ApprovalPanel({
  chat,
  projects,
}: {
  chat?: Pick<TaskChatNavigation, "approvals"> | undefined;
  projects: readonly Option[];
}) {
  const n = pendingCount(chat?.approvals);
  const [pick, setPick] = useState(false);
  return (
    <aside className="t25-pending" aria-label="AIからの確認待ち">
      <h2>確認：{n === null ? "未確認" : n + "件"}</h2>
      <p>予定には自動追加されません</p>
      {projects.length === 1 && projects[0] ? (
        <Link
          className="t25-board-link"
          to="/projects/$projectId"
          params={{ projectId: projects[0].id }}
          search={{ tab: "board" }}
        >
          ボードで確認 ›
        </Link>
      ) : (
        <>
          <button
            type="button"
            className="t25-board-link"
            aria-expanded={pick}
            disabled={!projects.length}
            onClick={() => setPick(!pick)}
          >
            ボードで確認 ›
          </button>
          {pick && (
            <ul aria-label="確認するボード">
              {projects.map((p) => (
                <li key={p.id}>
                  <Link
                    to="/projects/$projectId"
                    params={{ projectId: p.id }}
                    search={{ tab: "board" }}
                  >
                    {p.name}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  );
}
