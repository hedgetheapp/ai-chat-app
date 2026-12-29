import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import {
  ActualDuration,
  EstimatedDuration,
  FullDateTime,
  OngoingElapsed,
  StandardDateTime,
} from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { getJobStatusPresentation } from "../conversation/labels";
import { LinkDialog } from "../documents/link-dialog";
import { useOpenNote } from "../documents/use-open-note";
import { elapsed, isMoving, type Operations, standalone } from "./store";
import type { Baton, Card, Detail, Job, Timing } from "./types";

export function FetchFailure({ received, retry }: { received: number; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
      {!navigator.onLine ? "オフライン。前回取得した情報を表示中" : "最新の状態を取得できません"}
      <span>
        最終取得 <StandardDateTime value={received} />
      </span>
      <Button variant="outline" size="sm" onClick={retry}>
        再取得
      </Button>
    </div>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-border pt-3">
      <h4 className="text-xs font-semibold text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

/** 状態の判定・比較には使わず、利用者に見える文言だけを統一する。 */
function confirmationDisplayLabel(value: string): string {
  return value.replace(/承認待ち/g, "確認");
}

export function Status({
  item,
  operations = standalone,
  compact = false,
}: {
  item: Card | Job;
  compact?: boolean;
  operations?: Operations;
}) {
  const { operationFor, subscribeOperation } = operations;
  const id = "card_key" in item ? item.card_key : item.id;
  const operation = useSyncExternalStore(
    subscribeOperation,
    () => operationFor(id),
    () => undefined,
  );
  if ("card_type" in item && item.card_type === "task") {
    return (
      <StateBadge
        label={item.status === "deferred" ? "延期" : confirmationDisplayLabel(item.status_label)}
        state={
          item.status === "in_progress"
            ? "working"
            : item.status === "done" || item.status === "cancelled"
              ? "complete"
              : "idle"
        }
      />
    );
  }
  // §4-3 (review item 5): a status confirmed terminal on the item itself
  // (e.g. an approval success confirmed by the API response, applied to the
  // displayed job) must not be rolled back to a non-terminal state by a
  // stale operation override left over from an earlier action.
  const terminal = (status: string) =>
    status === "completed" || status === "cancelled" || status === "failed";
  const override =
    operation &&
    operation.state !== "sending" &&
    operation.state !== "refused" &&
    operation.state !== "unknown" &&
    operation.status !== item.status &&
    !(terminal(item.status) && !terminal(operation.status));
  if (override) {
    const current = getJobStatusPresentation(operation.status);
    return (
      <div>
        <StateBadge state={current.badgeState} label={current.label} />
        <p>ほかの項目は前回の取得時点の情報です。</p>
      </div>
    );
  }
  const pres = getJobStatusPresentation(item.status);
  const internal =
    item.status === "waiting_approval"
      ? "承認待ち"
      : item.status === "manual_review"
        ? "要確認停止"
        : item.status === "unresumable"
          ? "再開不能"
          : item.status === "handoff"
            ? "AI 間連携中"
            : null;
  const help =
    item.status === "manual_review"
      ? "会話で外部の結果を確認し、破棄または再実行を判断してください。"
      : item.status === "unresumable"
        ? "会話で同一実行セッションへの追加指示、または新規セッションでの再実行を確認してください。"
        : item.status === "failed"
          ? item.conversation_id
            ? "理由を確認し、会話を開いて該当の依頼を確認してください。"
            : "公開された理由と関連記録を確認してください。"
          : null;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <StateBadge state={pres.badgeState} label={confirmationDisplayLabel(item.status_label)} />
        {internal && !item.status_label.includes(internal) && (
          <span>{confirmationDisplayLabel(internal)}</span>
        )}
      </div>
      {!compact && item.error && (item.error.code || item.error.message) && (
        <p>理由：{[item.error.code, item.error.message].filter(Boolean).join(" / ")}</p>
      )}
      {!compact && help && <p>{help}</p>}
    </>
  );
}

export function actionLabel(status: string, origin: string | null) {
  if (origin && status === "waiting_approval") return "会話で承認を確認";
  if (origin && status === "manual_review") return "会話で結果を確認";
  return "会話を開く";
}

export function CancelControl({
  project,
  item,
  operations = standalone,
  label,
  confirmStop = false,
  className,
}: {
  label?: string;
  confirmStop?: boolean;
  className?: string;
  project: string | null;
  item: Job | Card;
  operations?: Operations;
}) {
  const { cancel, operationFor, permits, subscribeOperation, verifyOperation } = operations;
  const id = "card_key" in item ? item.card_key : item.id;
  const operation = useSyncExternalStore(
    subscribeOperation,
    () => operationFor(id),
    () => undefined,
  );
  if (!isMoving(item.status)) return null;
  if (operation?.state === "sending") return <p role="status">送信中…</p>;
  if (operation?.state === "requested" && operation.status === item.status) {
    return <p role="status">停止を要求しました</p>;
  }
  if (operation && !permits(id, item.status, item)) {
    const label = getJobStatusPresentation(operation.status).label;
    return (
      <div role="status">
        {operation.state === "unknown"
          ? "応答が不明です。状態を再確認してください。"
          : operation.state === "refused"
            ? "操作は受け付けられませんでした。状態を再確認してください。"
            : `現在の状態：${label}。表示の更新を確認してください。`}
        {operation.state === "requested" && <p>停止を要求しました</p>}
        <Button variant="outline" size="sm" onClick={() => void verifyOperation(project, id)}>
          状態を再確認
        </Button>
      </div>
    );
  }
  if ("cancel_requested" in item && item.cancel_requested) {
    return <p role="status">停止を要求しました</p>;
  }
  return (
    <Button
      variant="outline"
      size="sm"
      className={className}
      onClick={() => {
        if (confirmStop && !window.confirm("このジョブの手動停止を要求しますか？")) return;
        void cancel(project, id, item.status, item);
      }}
    >
      {label ?? (item.status === "queued" ? "取消" : "停止")}
    </Button>
  );
}

export function CompactClock({
  base,
  received,
  ticking,
}: {
  base: number;
  received: number;
  ticking: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    const handle = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(handle);
  }, [ticking]);
  return <OngoingElapsed seconds={elapsed(base, received, now, !ticking)} />;
}

export function Times({
  timing,
  running,
  received,
  held,
  measured,
  detail = false,
}: {
  timing: Timing;
  running: boolean;
  received: number;
  held: boolean;
  measured?: number | null;
  detail?: boolean;
}) {
  const { estimated_sec, started_at, ended_at, actual_sec, elapsed_sec } = timing;
  if (
    estimated_sec == null &&
    started_at == null &&
    ended_at == null &&
    actual_sec == null &&
    measured == null &&
    (!running || elapsed_sec == null)
  )
    return null;
  const content = (
    <div className="space-y-1">
      {estimated_sec !== null && (
        <p>
          見積 <EstimatedDuration seconds={estimated_sec} />
        </p>
      )}
      {started_at && (
        <p>
          開始 <FullDateTime value={started_at} />
        </p>
      )}
      {ended_at && (
        <p>
          終了 <FullDateTime value={ended_at} />
        </p>
      )}
      {running && elapsed_sec !== null && (
        <p>
          経過{" "}
          <CompactClock
            base={elapsed_sec}
            received={received}
            ticking={!held && !!started_at && !ended_at}
          />
        </p>
      )}
      {actual_sec !== null && (
        <p>
          実績（経過） <ActualDuration seconds={actual_sec} />
        </p>
      )}
      {measured != null && (
        <p>
          アプリ計測 <ActualDuration seconds={measured} />
        </p>
      )}
    </div>
  );
  return detail ? <Section title="時間">{content}</Section> : content;
}

export function BatonView({
  baton,
  name,
  onOpen,
}: {
  baton: Baton;
  name: string | undefined;
  onOpen?: (id: string, el: HTMLElement) => void;
}) {
  if (!baton) return null;
  const source =
    baton.source_type === "user_instruction"
      ? "清志の指示"
      : baton.source_type === "user_approval"
        ? "清志の承認"
        : baton.source_type === "routine"
          ? "ルーチン"
          : name;
  const previous = baton.source_job_id;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {source && <span>バトン：{source}</span>}
      {baton.hop_count != null && baton.max_hops != null && (
        <span>
          ホップ {baton.hop_count} / {baton.max_hops}
        </span>
      )}
      {previous && onOpen && (
        <Button variant="ghost" size="sm" onClick={(e) => onOpen(previous, e.currentTarget)}>
          前任ジョブを開く
        </Button>
      )}
    </div>
  );
}

export function Settings({
  item,
}: {
  item: {
    accepted_settings: Job["accepted_settings"];
    execution_session: Detail["execution_session"];
  };
}) {
  const accepted = item.accepted_settings;
  const session = item.execution_session;
  const requested = [accepted?.effective_model, accepted?.effective_effort]
    .filter(Boolean)
    .join(" / ");
  const actual = [session?.actual_model, session?.actual_effort].filter(Boolean).join(" / ");
  return (
    <>
      {requested && <p>受付時設定：{requested}</p>}
      {actual && <p>実使用：{actual}</p>}
      {session?.observed_model && <p>観測：{session.observed_model}</p>}
    </>
  );
}

export function Records({
  tasks,
  notes,
}: {
  tasks: Card["linked_tasks"];
  notes: Card["related_notes"];
}) {
  const openNote = useOpenNote();
  const [related, setRelated] = useState<Card["linked_tasks"][number] | null>(null);
  return (
    <>
      {!!tasks.length && (
        <Section title="関連タスク">
          {tasks.map((task) => (
            <div key={task.id}>
              <Link to="/tasks" className="underline">
                {task.title}
              </Link>{" "}
              <button type="button" onClick={() => setRelated(task)}>
                関連ノート
              </button>
            </div>
          ))}
        </Section>
      )}
      {!!notes.length && (
        <Section title="関連ノート">
          {notes.map((note) => (
            <button
              key={note.id}
              type="button"
              className="block text-left underline"
              onClick={(event) => openNote(note.id, event.currentTarget)}
            >
              {note.title}
            </button>
          ))}
        </Section>
      )}
      {related && (
        <LinkDialog taskId={related.id} title={related.title} onClose={() => setRelated(null)} />
      )}
    </>
  );
}
