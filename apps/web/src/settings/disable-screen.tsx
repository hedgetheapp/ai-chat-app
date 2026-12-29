import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { fetchJobDetail } from "../board/api";
import { useOpenJobDetail } from "../board/open-job-detail";
import { CancelControl, Status } from "../board/parts";
import { beginRead, operationsFor } from "../board/store";
import { useOutboxEngine } from "../frame";
import { formatDateTime } from "../lib/datetime";
import { sanitizeRelativeRedirect } from "../lib/redirect";
import { useWindows } from "../windows";
import type { WindowInstance } from "../windows/types";
import { confirmTarget, getSnapshot, type Kind, type ProtectionRow, reached } from "./disable-api";
import { action, Notice, Offline, primary, useOffline } from "./member-form";
import { failure, isAuth, isUncertain, useSnapshot, useWrite } from "./members-api";
import { SettingsShell } from "./settings-shell";

function JobRow({
  row,
  at,
  open,
  auth,
}: {
  row: ProtectionRow;
  at: number;
  open: (node: HTMLElement) => void;
  auth: (status: number) => void;
}) {
  const ops = operationsFor(useOutboxEngine());
  const operation = useSyncExternalStore(
    ops.subscribeOperation,
    () => ops.operationFor(row.id),
    () => undefined,
  );
  // §1.9 は一覧と件数の唯一の情報源。個別操作の可否・停止要求の確定情報だけ B1 で復元する。
  const fetchItem = useCallback(
    async (s: AbortSignal) => {
      const version = beginRead();
      const { job } = await fetchJobDetail(row.id, s).catch((e: unknown) => {
        if (
          !s.aborted &&
          e &&
          typeof e === "object" &&
          "status" in e &&
          typeof e.status === "number"
        )
          auth(e.status);
        throw e;
      });
      if (!s.aborted) ops.recordRead(job, version, Date.now());
      return { job, at };
    },
    [at, auth, ops, row.id],
  );
  const item = useSnapshot(fetchItem, false);
  const job = item.data?.job;
  // 個別結果は再同期の失敗・途中で隠さない。操作を解禁するのは今の一覧取得と一致する詳細だけ。
  const latest = item.data?.at === at && !item.loading && !item.error;
  return (
    <li className="space-y-2 py-3">
      <h2 className="font-medium">{row.title}</h2>
      <p>
        {row.project_name ?? "メイン会話"} ・ {row.target_member_name}
      </p>
      <p>
        <span className="rounded border border-border px-2">
          {row.status === "queued" ? "待機中" : "作業中"}
        </span>{" "}
        {row.started_at ? "開始" : "受付"}{" "}
        {formatDateTime(row.started_at ?? row.created_at)}
      </p>
      <button type="button" className={action} onClick={(e) => open(e.currentTarget)}>
        ジョブ詳細
      </button>
      {job ? (
        <>
          {!latest && operation?.state === "unknown" ? (
            <p role="status">個別操作の応答不明。最新状態を確認してください。</p>
          ) : (
            <Status item={job} operations={ops} />
          )}
          {latest && job.status === row.status ? (
            <CancelControl key={job.status} item={job} operations={ops} project={job.project_id} />
          ) : (
            <p>
              {latest
                ? "状態が変わりました。最新件数を再取得してください。"
                : "個別操作の最新状態を確認中です。"}
            </p>
          )}
        </>
      ) : !item.error ? (
        <span>操作を確認中…</span>
      ) : null}
      {item.error && (
        <button type="button" className={action} onClick={() => void item.refresh()}>
          個別操作の状態を再取得
        </button>
      )}
    </li>
  );
}

export function DisableScreen() {
  const { providerId, memberId } = useParams({ strict: false }) as {
    providerId?: string;
    memberId?: string;
  };
  const kind = providerId ? "providers" : "members";
  const id = providerId ?? memberId ?? "";
  const search = useSearch({ strict: false }) as { returnTo?: unknown };
  const back =
    sanitizeRelativeRedirect(search.returnTo) ?? (providerId ? "/settings" : "/settings/members");
  return <Confirmation key={kind + ":" + id} id={id} kind={kind} back={back} />;
}
function Confirmation({ id, kind, back }: { id: string; kind: Kind; back: string }) {
  const provider = kind === "providers",
    backLabel = provider ? "接続設定に戻る" : "メンバー名鑑に戻る";
  const navigate = useNavigate(),
    offline = useOffline();
  const load = useCallback((s: AbortSignal) => getSnapshot(kind, id, s), [id, kind]);
  const { data, at, error, loading, refresh } = useSnapshot(load);
  const write = useWrite(),
    ops = operationsFor(useOutboxEngine()),
    open = useOpenJobDetail(),
    manager = useWindows();
  const [detailStatus, setDetailStatus] = useState(0);
  const auth = useCallback((status: number) => {
    if (status === 401 || status === 403) setDetailStatus((previous) => Math.max(previous, status));
  }, []);
  const [watch, setWatch] = useState<string | null>(null),
    seen = useRef<"exact" | "other" | null>(null);
  useEffect(() => {
    if (!watch) return;
    const jobs = manager.windows.filter(
      (w: WindowInstance) => w.target.kind === "job" && w.displayState !== "minimized",
    );
    if (jobs.some((w: WindowInstance) => w.target.id === watch)) {
      seen.current = "exact";
      return;
    }
    // 既存の S13 の履歴から復帰する場合、基盤の target は遷移前のジョブ。
    if (jobs.length && seen.current !== "exact") {
      seen.current = "other";
      return;
    }
    if (seen.current) {
      seen.current = null;
      setWatch(null);
      void refresh();
    }
  }, [manager.windows, watch, refresh]);
  useEffect(
    () =>
      ops.observeResults((_p, key, boardOnly) => {
        if (!boardOnly && data?.protection.jobs.some((row) => row.id === key)) void refresh();
      }),
    [ops, refresh, data],
  );
  const forbidden =
    detailStatus === 403 || [error, write.error].some((e) => e?.kind === "forbidden");
  const expired = detailStatus === 401 || [error, write.error].some(isAuth);
  if (forbidden) return <p>このアカウントでは利用できません</p>;
  const t = data?.subject,
    j = data?.protection,
    done = t && reached(t);
  const disabled = !t || loading || write.busy || expired || offline || isUncertain(write.error);
  const reload = async () => {
    if (await refresh()) {
      setDetailStatus(0);
      write.setError(undefined);
    }
  };
  const submit = () => {
    if (disabled || !t || reached(t)) return;
    void write.run(
      async (s) => {
        await confirmTarget(t, s);
        if (!s.aborted) await navigate({ href: back });
      },
      (e) => {
        if (e.kind === "stale") void refresh(true);
      },
    );
  };
  return (
    <SettingsShell testId="screen-s4" standalone>
      <section className="space-y-4 break-words text-sm text-foreground">
        <a
          className={action}
          href={back}
          onClick={(e) => {
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.button === 0) {
              e.preventDefault();
              void navigate({ href: back });
            }
          }}
        >
          {backLabel}
        </a>
        <h1 className="text-lg font-semibold">
          {t
            ? t.kind === "providers"
              ? t.item.display_name + "を無効にする"
              : t.item.name + "をアーカイブする"
            : loading
              ? "確認情報を取得中"
              : "確認情報"}
        </h1>
        {write.error?.kind === "stale" ? (
          <p role="alert">確認画面を開いた後に状態が変更されました。最新状態を確認してください</p>
        ) : (
          <Notice error={write.error} retry={reload} />
        )}
        <Offline at={at} />
        {detailStatus === 401 && <Notice error={failure(401, "GET")} retry={reload} />}
        {error && (
          <Notice error={error} retry={reload} at={at} initial="対象ジョブを取得できませんでした" />
        )}
        <aside className="space-y-1 rounded border-l-4 border-[var(--color-awaiting)] bg-surface p-3">
          {provider ? (
            <>
              <p>
                無効化すると、この接続への新規受付を停止します。受付済みのジョブは、無効化後も起動・再試行される場合があります
              </p>
              <p>
                過去の会話履歴、記憶、タスク記録、ドキュメント作成者表記、メンバー戦歴、および受付済みジョブの設定は保持されます
              </p>
            </>
          ) : (
            <>
              <p>
                アーカイブすると、このメンバーは新規配属および新規指名（既存配属経由を含む）の候補から外れます。受付済みのジョブは、アーカイブ後も起動・再試行される場合があります
              </p>
              <p>過去の記録・戦歴・既存配属の設定値は保持されます</p>
            </>
          )}
        </aside>
        {t && j && (
          <>
            <p>
              現在：{provider ? (done ? "無効" : "有効") : done ? "アーカイブ済み" : "未アーカイブ"}
              （更新 {formatDateTime(t.item.updated_at)}）
            </p>
            <p className="text-base font-medium">
              受付済み（待機中）：{j.counts.queued}件　作業中：{j.counts.working}件
            </p>
            <p>
              件数は {formatDateTime(new Date(at))}{" "}
              時点の値です。確認表示の後に受付済みになったジョブにも同じ保護が適用されます。
            </p>
            <button
              className={action}
              type="button"
              disabled={loading || write.busy}
              onClick={() => void reload()}
            >
              最新件数を再取得
            </button>
            {t.kind === "providers" ? (
              <details>
                <summary className="min-h-11">
                  この接続を使用中のメンバー：{t.item.member_count}名
                </summary>
                {t.names?.join("、") ?? "メンバー名を取得できません"}
              </details>
            ) : (
              <p>
                有効な配属先プロジェクト：{t.total === null ? "取得できません" : t.total + "件"}
              </p>
            )}
            {j.jobs.length ? (
              <ul className="divide-y divide-border">
                {j.jobs.map((row) => (
                  <JobRow
                    key={row.id}
                    row={row}
                    at={at}
                    auth={auth}
                    open={(node) => {
                      seen.current = null;
                      setWatch(row.id);
                      open(row.id, row.title, node);
                    }}
                  />
                ))}
              </ul>
            ) : (
              <p>現在、受付済み（待機中）または作業中のジョブはありません。</p>
            )}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          {done ? (
            <p>{backLabel}から一覧をご確認ください。</p>
          ) : (
            <button type="button" className={primary} disabled={disabled} onClick={submit}>
              {write.busy
                ? "処理中…"
                : provider
                  ? "この接続を無効にする"
                  : "このメンバーをアーカイブする"}
            </button>
          )}
          <button
            type="button"
            className={action}
            disabled={write.busy}
            onClick={() => void navigate({ href: back })}
          >
            キャンセル
          </button>
        </div>
      </section>
    </SettingsShell>
  );
}
