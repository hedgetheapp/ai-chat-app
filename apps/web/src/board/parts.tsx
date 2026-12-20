import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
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
import { useOpenNote } from "../documents/document-detail-screen";
import { LinkDialog } from "../documents/link-dialog";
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

export function Status({
  item,
  operations = standalone,
  compact = false,
}: {
  item: Card | Job;
  operations?: Operations;
  compact?: boolean;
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
        label={item.status === "deferred" ? "延期" : item.status_label}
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
  const override =
    operation &&
    operation.state !== "sending" &&
    operation.state !== "refused" &&
    operation.state !== "unknown" &&
    operation.status !== item.status;
  if (override) {
    const current = getJobStatusPresentation(operation.status);
    if (compact) return <StateBadge state={current.badgeState} label={current.label} />;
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
  if (compact) {
    const label =
      internal && !item.status_label.includes(internal)
        ? `${item.status_label}（${internal}）`
        : item.status_label;
    return <StateBadge state={pres.badgeState} label={label} />;
  }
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
        <StateBadge state={pres.badgeState} label={item.status_label} />
        {internal && !item.status_label.includes(internal) && <span>{internal}</span>}
      </div>
      {item.error && (item.error.code || item.error.message) && (
        <p>理由：{[item.error.code, item.error.message].filter(Boolean).join(" / ")}</p>
      )}
      {help && <p>{help}</p>}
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
}: {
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
    <Button variant="outline" size="sm" onClick={() => void cancel(project, id, item.status, item)}>
      {item.status === "queued" ? "取消" : "停止"}
    </Button>
  );
}

function Clock({ base, received, ticking }: { base: number; received: number; ticking: boolean }) {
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
  if (detail) {
    return (
      <Section title="時間">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {estimated_sec != null && (
            <span>
              見積 <EstimatedDuration seconds={estimated_sec} />
            </span>
          )}
          {started_at && (
            <span>
              開始 <FullDateTime value={started_at} />
            </span>
          )}
          {ended_at && (
            <span>
              終了 <FullDateTime value={ended_at} />
            </span>
          )}
          {running && elapsed_sec != null && (
            <span>
              経過{" "}
              <Clock
                base={elapsed_sec}
                received={received}
                ticking={!held && !!started_at && !ended_at}
              />
            </span>
          )}
          {actual_sec != null && (
            <span>
              実績（経過） <ActualDuration seconds={actual_sec} />
            </span>
          )}
          {measured != null && (
            <span>
              アプリ計測 <ActualDuration seconds={measured} />
            </span>
          )}
        </div>
      </Section>
    );
  }
  return (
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
          <Clock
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
}

const boardTimeFormat = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function boardTime(value: string) {
  const parts = boardTimeFormat.formatToParts(new Date(value));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: get("year"),
    date: `${get("month")}月${get("day")}日`,
    clock: `${get("hour")}:${get("minute")}`,
  };
}

function BoardActualDuration({ seconds }: { seconds: number }) {
  return seconds < 60 ? <>{seconds}秒</> : <ActualDuration seconds={seconds} />;
}

export function BoardJobTime({ timing }: { timing: Timing }) {
  const { started_at, ended_at, actual_sec } = timing;
  const start = started_at ? boardTime(started_at) : null;
  const end = ended_at ? boardTime(ended_at) : null;
  const differentYear = !!start && !!end && start.year !== end.year;
  const sameDay = !!start && !!end && start.year === end.year && start.date === end.date;
  return (
    <span className="tabular-nums">
      {started_at && start ? (
        <time dateTime={started_at}>
          {differentYear && `${start.year}年`}
          {start.date} {start.clock}
        </time>
      ) : (
        "開始未定"
      )}
      {ended_at && end && (
        <>
          –
          <time dateTime={ended_at}>
            {!sameDay && `${differentYear ? `${end.year}年` : ""}${end.date} `}
            {end.clock}
          </time>
        </>
      )}
      {actual_sec != null && (
        <>
          {" "}
          ・ <BoardActualDuration seconds={actual_sec} />
        </>
      )}
    </span>
  );
}

function BoardFullTime({ value }: { value: string }) {
  const { year, date, clock } = boardTime(value);
  return <time dateTime={value}>{`${year}年${date} ${clock}`}</time>;
}

export function BoardJobTimeDetails({
  timing,
  title,
  titleId,
  status,
}: {
  timing: Timing;
  title: string;
  titleId: string;
  status: ReactNode;
}) {
  const panel = useRef<HTMLDialogElement | null>(null);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const headingId = useId();
  const { started_at, ended_at, actual_sec } = timing;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-controls={panelId}
        aria-describedby={titleId}
        aria-label="時刻・状態を確認"
        className="m-0 inline-flex min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] shrink-0 items-center justify-center whitespace-nowrap border-0 p-0 text-xs underline"
        onClick={() => {
          const dialog = panel.current;
          if (dialog && !dialog.open) {
            dialog.showModal();
            setOpen(true);
          }
        }}
      >
        時刻・状態
      </button>
      <dialog
        id={panelId}
        ref={panel}
        aria-labelledby={headingId}
        onClose={() => setOpen(false)}
        className="m-auto max-h-[calc(100%_-_2rem)] w-[min(24rem,calc(100%_-_2rem))] overflow-auto rounded-[var(--radius-md)] border border-border bg-background p-4 text-sm text-foreground [overflow-wrap:anywhere] backdrop:bg-black/40"
      >
        <h4 id={headingId} className="font-semibold">
          ジョブの時刻と状態（日本時間）
        </h4>
        <p className="mt-1">{title}</p>
        {open && <div className="mt-1 [&_span]:whitespace-normal">{status}</div>}
        <dl className="mt-3 space-y-1">
          <div>
            <dt className="inline text-muted-foreground">開始：</dt>
            <dd className="inline">
              {started_at ? <BoardFullTime value={started_at} /> : "開始未定"}
            </dd>
          </div>
          <div>
            <dt className="inline text-muted-foreground">終了：</dt>
            <dd className="inline">{ended_at ? <BoardFullTime value={ended_at} /> : "終了未定"}</dd>
          </div>
          <div>
            <dt className="inline text-muted-foreground">所要時間：</dt>
            <dd className="inline">
              {actual_sec == null ? "実測なし" : <BoardActualDuration seconds={actual_sec} />}
            </dd>
          </div>
        </dl>
        <form method="dialog" className="mt-3 flex justify-end">
          <button type="submit" className="min-h-[var(--size-touch-target-min)] px-2 underline">
            閉じる
          </button>
        </form>
      </dialog>
    </>
  );
}

export function BatonView({
  baton,
  name,
  onOpen,
}: {
  baton: Baton;
  name: string | undefined;
  onOpen: (id: string, el: HTMLElement) => void;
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
      {previous && (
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
