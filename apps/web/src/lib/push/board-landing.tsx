import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { fetchBoard } from "../../board/api";
import type { SectionCard } from "../../board/types";

// The frozen baseline has project-scoped board tabs but no /board route.
// Resolve the push selection from the authenticated all-projects read, not
// from the notification text. No approval/action is performed on landing.
export function PushBoardLanding({ caseId }: { caseId?: string }) {
  const [rows, setRows] = useState<SectionCard[] | null>(null);
  const [attempt, retry] = useState(0);
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const failed = failedAt === attempt;
  useEffect(() => {
    const ctrl = new AbortController();
    setRows(null);
    void fetchBoard("@all", ctrl.signal).then(
      (board) => {
        if (!ctrl.signal.aborted) {
          setRows(
            board.sections?.flatMap((s) => s.cards.filter((r) => r.card_type === "case")) ?? [],
          );
        }
      },
      () => {
        if (!ctrl.signal.aborted) setFailedAt(attempt);
      },
    );
    return () => ctrl.abort();
  }, [attempt]);
  const selected = caseId ? rows?.filter((r) => r.card_key === caseId) : rows;
  return (
    <section aria-label="ボード">
      <h1>ボード</h1>
      {failed ? (
        <p role="alert">
          取得できませんでした。
          <button type="button" onClick={() => retry((v) => v + 1)}>
            再取得
          </button>
        </p>
      ) : !selected ? (
        <p role="status">読み込み中</p>
      ) : !selected.length ? (
        <p>{caseId ? "対象の案件は見つかりません" : "案件はありません"}</p>
      ) : (
        selected.map((row) => (
          <article key={row.card_key}>
            <h2>
              {caseId ? (
                row.title
              ) : (
                <Link to="/board" search={{ case: row.card_key }}>
                  {row.title}
                </Link>
              )}
            </h2>
            <p>{row.status_label}</p>
            {caseId && <p>{row.case_info?.condition_text}</p>}
            {row.project_id && (
              <Link
                to="/projects/$projectId"
                params={{ projectId: row.project_id }}
                search={{ tab: "board" }}
              >
                プロジェクトのボード
              </Link>
            )}
          </article>
        ))
      )}
      {caseId && (
        <Link to="/board" search={{}}>
          全案件
        </Link>
      )}
    </section>
  );
}
