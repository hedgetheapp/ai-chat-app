import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FullDateTime } from "../components/time";
import { useProjects } from "../frame/projects-context";
import { Refusal } from "../tasks/api";
import { changePositions, type DiffLine, diffLines, diffParts } from "./diff";
import { Dialog } from "./document-actions";
import { DocumentMarkdown as Markdown } from "./document-markdown";
import {
  approve,
  authorText,
  type Comparison,
  comparison,
  detail,
  docPath,
  operationId,
  relatedTasks,
  statusNames,
  write,
} from "./documents-api";
import { matchingPeek } from "./g7-view-state";
import { offlineReason, useOnline } from "./resource";
import { approvalNotices, type RevisionIssue, revisionIssue } from "./revision-state";
import "./style.css";

const issueCopy: Record<RevisionIssue, string> = {
  processed: "この改訂案はすでに処理されています。",
  archived: "元文書は現在の正本ではありません。別の改訂案が先に承認された可能性があります。",
  missing: "起案時の基準版が記録されていないため、承認できません。",
  mismatch: "起案後に元の正本が更新されました。現在の正本を基に再起案してください。",
  updated: "確認後に文書が更新されました。最新の内容を読み直してください。",
};
type Snapshot = Comparison & {
  links: number;
  latestCanonicalId: string | null;
  directSuccessorId: string | null;
  time: string;
};
type View = "raw" | "proposal";
export function RevisionReviewRoute() {
  const { documentId } = useParams({ from: "/documents/$documentId/revision-review" });
  return <RevisionReview key={documentId} documentId={documentId} />;
}
function DiffRow({ line, n, prefix }: { line: DiffLine; n: number; prefix: string }) {
  const mark = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
  return (
    <div id={`${prefix}-line-${n}`} className={`doc-diff-row doc-diff-${line.kind}`} tabIndex={-1}>
      <span aria-hidden="true">{mark}</span>
      {line.kind !== "same" && (
        <span className="sr-only">{line.kind === "add" ? "追加" : "削除"}</span>
      )}
      <span>{line.text}</span>
    </div>
  );
}
function Difference({ snap }: { snap: Comparison }) {
  const prefix = useId();
  const [view, setView] = useState<View>("raw");
  const [all, setAll] = useState(false),
    [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [position, setPosition] = useState(-1);
  const lines = useMemo(
    () => diffLines(snap.base.content_md, snap.proposal.content_md),
    [snap.base.content_md, snap.proposal.content_md],
  );
  const positions = useMemo(() => changePositions(lines), [lines]);
  const parts = useMemo(
    () =>
      diffParts(lines).map((part) => ({
        ...part,
        rows: part.lines.map((line, offset) => ({ line, n: part.start + offset })),
      })),
    [lines],
  );
  const titleChanged = snap.base.title !== snap.proposal.title;
  function step(delta: number) {
    const next = Math.min(Math.max(position + delta, 0), positions.length - 1);
    const n = positions[next];
    if (n === undefined) return;
    setPosition(next);
    const row = document.getElementById(`${prefix}-line-${n}`);
    row?.scrollIntoView({ block: "nearest" });
    row?.focus({ preventScroll: true });
  }
  return (
    <>
      <fieldset className="doc-review-segments">
        <legend>表示切替</legend>
        {(
          [
            ["raw", "差分"],
            ["proposal", "プレビュー"],
          ] as const
        ).map(([value, label]) => (
          <label key={value}>
            <input
              type="radio"
              name={`${prefix}-view`}
              checked={view === value}
              onChange={() => setView(value)}
            />{" "}
            {label}{" "}
          </label>
        ))}
      </fieldset>
      {view === "raw" ? (
        <section aria-label="統合差分">
          {titleChanged && (
            <section aria-label="タイトル差分">
              <h2>タイトル差分</h2>
              <DiffRow prefix={prefix} line={{ kind: "remove", text: snap.base.title }} n={-2} />
              <DiffRow prefix={prefix} line={{ kind: "add", text: snap.proposal.title }} n={-1} />
            </section>
          )}
          {!titleChanged && positions.length === 0 && (
            <p>
              タイトル・本文に差分はありません。承認すると、この改訂案が新しい正本になり、元の正本はアーカイブされます。
            </p>
          )}
          {positions.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => {
                  setAll(!all);
                  setExpanded(new Set());
                }}
              >
                {all ? "変更箇所のみ" : "すべて展開"}
              </button>{" "}
              <button type="button" disabled={position <= 0} onClick={() => step(-1)}>
                前の変更
              </button>{" "}
              <button
                type="button"
                disabled={position >= positions.length - 1}
                onClick={() => step(1)}
              >
                次の変更
              </button>
              <div className="doc-diff">
                {parts.map((part) =>
                  part.kind === "collapsed" && !all && !expanded.has(part.start) ? (
                    <button
                      key={part.start}
                      type="button"
                      onClick={() => setExpanded((old) => new Set([...old, part.start]))}
                    >
                      変更のない {part.lines.length} 行を展開
                    </button>
                  ) : (
                    <div key={part.start}>
                      {part.rows.map(({ line, n }) => (
                        <DiffRow prefix={prefix} key={n} line={line} n={n} />
                      ))}
                    </div>
                  ),
                )}
              </div>
            </>
          )}
        </section>
      ) : (
        <Markdown content={snap.proposal.content_md} />
      )}
    </>
  );
}
// The host mounts a single surface per proposal. Route and panel share guard logic.
export function RevisionReviewPanel({ documentId }: { documentId: string }) {
  return <RevisionReview key={documentId} documentId={documentId} panel />;
}
// This is a read-only comparison surface. A request is tied to the actual
// confirmed document observation (including its revision), not the draft.
export function RevisionPeek({
  proposalId,
  baseId,
  baseRevision,
  projectId,
  baseWitness,
  enabled,
}: {
  proposalId: string;
  baseId: string;
  baseRevision: number;
  projectId: string | null;
  baseWitness: object;
  enabled: boolean;
}) {
  const online = useOnline();
  const [refreshNo, refresh] = useState(0);
  const request = useMemo(
    () => ({
      proposalId,
      baseId,
      baseRevision,
      projectId,
      baseWitness,
      refreshNo,
      enabled,
      online,
    }),
    [proposalId, baseId, baseRevision, projectId, baseWitness, refreshNo, enabled, online],
  );
  const [observation, setObservation] = useState<{
    request: typeof request;
    snapshot?: Comparison;
    receivedAt?: string;
    failed?: string;
  } | null>(null);
  useEffect(() => {
    if (!request.enabled || !request.online) return;
    const abort = new AbortController();
    void comparison(request.proposalId, abort.signal)
      .then((v) => {
        if (abort.signal.aborted) return;
        if (!matchingPeek(request, v)) {
          setObservation({
            request,
            failed: "現在の確認済み版または比較対象と一致しません。正本を再読み込みしてください。",
          });
          return;
        }
        setObservation({ request, snapshot: v, receivedAt: new Date().toISOString() });
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setObservation({ request, failed: "比較内容を確認できません。" });
      });
    return () => abort.abort();
  }, [request]);
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === "visible") refresh((n) => n + 1);
    };
    const reconnect = () => refresh((n) => n + 1);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", reconnect);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", reconnect);
    };
  }, []);
  // Invalidate old data on render, before passive effects run; also reject a
  // late response from a previous request even when its document IDs match.
  const current = observation?.request === request ? observation : null;
  const snap =
    enabled && online && current?.snapshot && matchingPeek(request, current.snapshot)
      ? current.snapshot
      : null;
  return (
    <section aria-label="改訂案の差分">
      <h2>AIからの改訂案</h2>
      <p>
        正本の参照版：{baseRevision}
        {(!enabled || !online) && "（現在の状態は未確認）"}
      </p>
      {snap ? (
        <>
          <p>
            比較確認済み：正本 版 {snap.base.revision} ／ 改訂案 版 {snap.proposal.revision}
          </p>
          {current?.receivedAt && (
            <p>
              取得：
              <FullDateTime value={current.receivedAt} />
            </p>
          )}
          {snap.proposal.base_document_revision !== snap.base.revision && (
            <p className="doc-warning">
              起案時の基準版は{snap.proposal.base_document_revision ?? "未確認"}です。
              この比較だけでは承認可能とは判断できません。
            </p>
          )}
          <Difference
            key={JSON.stringify([proposalId, baseRevision, snap.proposal.revision, refreshNo])}
            snap={snap}
          />
        </>
      ) : (
        <p role="status">
          {!enabled || !online
            ? "正本の現行状態を確認できないため、比較を保留しています。"
            : (current?.failed ?? "比較内容を取得中")}
        </p>
      )}
      <button type="button" disabled={!enabled || !online} onClick={() => refresh((n) => n + 1)}>
        比較を再読み込み
      </button>
    </section>
  );
}
function RevisionReview({ documentId, panel = false }: { documentId: string; panel?: boolean }) {
  const navigate = useNavigate();
  const online = useOnline();
  // A keyed screen must never navigate on behalf of a completed, departed operation.
  const screen = useRef<string | null>(null);
  useLayoutEffect(() => {
    screen.current = documentId;
    return () => {
      screen.current = null;
    };
  }, [documentId]);
  const rejected = useRef("");
  const projects = useProjects();
  const [value, setValue] = useState<Snapshot | null>(null),
    [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [inherit, setInherit] = useState(true);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const [unknown, setUnknown] = useState(false),
    [returned, setReturned] = useState(false);
  const [refusal, setRefusal] = useState(""),
    [updated, setUpdated] = useState(false);
  const [archive, setArchive] = useState(false);
  const pending = useRef<string | null>(null),
    lock = useRef(false),
    fetching = useRef(false);
  const current = useRef<Snapshot | null>(null),
    owner = useRef<AbortController | null>(null);
  const refresh = useCallback(
    async (inspect = false) => {
      if (lock.current || (inspect && pending.current)) return null;
      owner.current?.abort();
      const c = new AbortController();
      owner.current = c;
      setLoading(true);
      fetching.current = true;
      try {
        const pair = await comparison(documentId, c.signal);
        const [links, previous] = await Promise.all([
          relatedTasks(pair.base.id, c.signal),
          pair.base.doc_status === "canonical" && !rejected.current
            ? null
            : detail(pair.base.id, c.signal),
        ]);
        if (c.signal.aborted) return null;
        if (
          previous &&
          (previous.revision !== pair.base.revision || previous.doc_status !== pair.base.doc_status)
        )
          throw new Error("Base changed during refresh");
        const next: Snapshot = {
          ...pair,
          links: links.length,
          latestCanonicalId: previous?.latest_canonical_document_id ?? null,
          directSuccessorId: previous?.successor_document_id ?? null,
          time: new Date().toISOString(),
        };
        const seen = current.current;
        if (inspect && seen) {
          if (
            seen.proposal.revision !== next.proposal.revision ||
            seen.base.revision !== next.base.revision ||
            seen.proposal.doc_status !== next.proposal.doc_status ||
            seen.base.doc_status !== next.base.doc_status ||
            seen.links !== next.links ||
            seen.latestCanonicalId !== next.latestCanonicalId ||
            seen.directSuccessorId !== next.directSuccessorId
          )
            setUpdated(true);
        } else {
          current.current = next;
          setValue(next);
          setInherit(true);
          rejected.current = "";
          setRefusal("");
          setUpdated(false);
        }
        setLoadError("");
        return next;
      } catch (e) {
        if (!c.signal.aborted) setLoadError(e instanceof Refusal ? e.code : "unavailable");
        return null;
      } finally {
        if (!c.signal.aborted) {
          setLoading(false);
          fetching.current = false;
        }
      }
    },
    [documentId],
  );
  useEffect(() => {
    void refresh();
    const check = () => {
      if (document.visibilityState === "visible") void refresh(true);
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      owner.current?.abort();
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [refresh]);
  const readonly =
    !!value?.proposal.project_id &&
    (projects.error ||
      projects.isLoading ||
      projects.projects.find((p) => p.id === value.proposal.project_id)?.status !== "active");
  const issue = value ? revisionIssue(value, refusal, updated) : undefined;
  const staleFacts = !!refusal || !!loadError || updated;
  const disabled =
    !online ||
    busy ||
    loading ||
    readonly ||
    !!loadError ||
    unknown ||
    !!issue ||
    !!refusal ||
    value?.proposal.project_id !== value?.base.project_id;
  async function submit() {
    if (!value || disabled || lock.current || fetching.current || !navigator.onLine) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    const trace = operationId();
    pending.current = trace;
    let documentSaved: Awaited<ReturnType<typeof approve>> | null = null;
    try {
      documentSaved = await approve(value, !!value.base.is_pinned_context && inherit, trace);
      approvalNotices.set(documentSaved.id, {
        previous: value.base.id,
        pinOmitted: !!value.base.is_pinned_context && !documentSaved.is_pinned_context,
        tasks: value.links,
      });
      setReturned(true);
      setMessage("承認しました。");
    } catch (e) {
      if (e instanceof Refusal) {
        rejected.current = e.code;
        setRefusal(e.code);
        pending.current = null;
        setMessage(`承認できませんでした：${e.code}`);
      } else {
        setUnknown(true);
        setMessage("承認結果を確認できません");
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (documentSaved && screen.current === documentId && pending.current === trace) {
      pending.current = null;
      await navigate({
        to: "/documents/$documentId",
        params: { documentId: documentSaved.id },
      }).catch(() => {});
    }
  }
  async function reconcile() {
    const latest = await refresh();
    if (!latest) return;
    setUnknown(false);
    pending.current = null;
    if (latest.proposal.doc_status === "canonical" && latest.base.doc_status === "archived") {
      setReturned(true);
      setMessage(
        "新しい正本と旧版を確認しました。この送信による確定かは再取得だけでは判定できません。",
      );
    } else {
      setMessage("最新の状態を取得しました。承認する場合は改めて内容を確認してください。");
    }
  }
  async function archiveProposal() {
    if (
      value?.proposal.doc_status !== "proposal" ||
      staleFacts ||
      !online ||
      readonly ||
      busy ||
      loading ||
      unknown ||
      lock.current ||
      fetching.current ||
      !navigator.onLine
    )
      return;
    lock.current = true;
    setBusy(true);
    setArchive(false);
    setMessage("送信中…");
    let confirmed = false;
    try {
      await write(
        `${docPath(documentId)}/archive`,
        "POST",
        { expected_revision: value.proposal.revision },
        documentId,
      );
      confirmed = true;
      setMessage("改訂案をアーカイブしました");
    } catch (e) {
      if (e instanceof Refusal) {
        rejected.current = e.code;
        setRefusal(e.code);
        setMessage(`変更できませんでした：${e.code}`);
      } else {
        setUnknown(true);
        setMessage("アーカイブ結果を確認できません");
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (confirmed) {
      setRefusal("not_a_revision_proposal");
      await refresh();
    }
  }
  const rejectHint = useId();
  const Surface = panel ? "section" : "main";
  return (
    <Surface className="doc doc-review" aria-label="改訂案の比較・承認">
      <div className="doc-review-scroll">
        <nav>
          <Link to="/documents/$documentId" params={{ documentId }}>
            この文書を開く
          </Link>
        </nav>
        <h1>改訂案の比較・承認</h1>
        {!online && (
          <p role="status">
            {offlineReason}
            {value && (
              <>
                {" "}
                最終取得 <FullDateTime value={value.time} />
              </>
            )}
          </p>
        )}
        {loading && <p role="status">比較内容を取得中</p>}
        {loadError && (
          <p role="alert">
            {loadError === "not_a_revision_proposal"
              ? "指定された文書は改訂案ではありません"
              : loadError === "base_document_not_found"
                ? "元の正本が見つかりません"
                : loadError === "document_not_found"
                  ? "改訂案が見つかりません"
                  : !navigator.onLine
                    ? "オフラインです"
                    : "比較内容を取得できませんでした"}
            {value && (
              <>
                。最後の表示を保持しています。最終取得 <FullDateTime value={value.time} />
              </>
            )}{" "}
            <button
              type="button"
              disabled={busy || loading}
              onClick={() => void (unknown ? reconcile() : refresh())}
            >
              再取得
            </button>
          </p>
        )}
        {value && (
          <>
            <section aria-label="比較の情報">
              <h2>改訂案：{value.proposal.title}</h2>
              <p>
                作成者：{authorText(value.proposal.author)} ·{" "}
                {statusNames[value.proposal.doc_status]} · 版 {value.proposal.revision} · 起案{" "}
                <FullDateTime value={value.proposal.created_at} /> · 更新{" "}
                <FullDateTime value={value.proposal.updated_at} />
              </p>
              <h2>元の正本：{value.base.title}</h2>
              <p>
                作成者：{authorText(value.base.author)} · {statusNames[value.base.doc_status]} ·
                起案時の基準版 {value.proposal.base_document_revision ?? "記録なし"} · 現在の版{" "}
                {value.base.revision} · AI参照 {value.base.is_pinned_context ? "ON" : "OFF"} ·
                リンク {value.links} 件 · 更新 <FullDateTime value={value.base.updated_at} />
              </p>
              <p>
                所属：
                {projects.projects.find((p) => p.id === value.proposal.project_id)?.name ??
                  value.proposal.project_id ??
                  "未所属"}
              </p>
            </section>
            <aside className="doc-warning" aria-label="旧版リンクへの影響">
              既存タスクからのリンク（{value.links}
              件）は旧版を指し続けます。承認後に、新しい正本へ必要なリンクを手動で作成できます。
            </aside>
            <Difference key={`${value.base.revision}:${value.proposal.revision}`} snap={value} />
            <Link to="/documents/$documentId" params={{ documentId: value.base.id }}>
              元文書の全文を開く
            </Link>
            {issue && (
              <aside aria-label="承認の競合">
                <p>{issueCopy[issue]}</p>
                {staleFacts ? (
                  <p>最後に取得した比較を表示しています。現在の版・状態は未確認です。</p>
                ) : (
                  <>
                    <p>
                      元文書：{statusNames[value.base.doc_status]}／現在の版 {value.base.revision} ·
                      改訂案：{statusNames[value.proposal.doc_status]}
                    </p>
                    <Link to="/documents/$documentId" params={{ documentId: value.base.id }}>
                      {value.base.doc_status === "canonical"
                        ? "現在の元正本を開く"
                        : "元文書（旧版）を開く"}
                    </Link>
                  </>
                )}{" "}
                {!staleFacts && value.latestCanonicalId && (
                  <Link
                    to="/documents/$documentId"
                    params={{ documentId: value.latestCanonicalId }}
                  >
                    現在の後継正本を開く
                  </Link>
                )}{" "}
                {!staleFacts &&
                  value.directSuccessorId &&
                  value.directSuccessorId !== value.latestCanonicalId && (
                    <Link
                      to="/documents/$documentId"
                      params={{ documentId: value.directSuccessorId }}
                    >
                      直接の後継を履歴として開く（現在の正本ではありません）
                    </Link>
                  )}{" "}
                {value.proposal.project_id && (
                  <Link to="/projects/$projectId" params={{ projectId: value.proposal.project_id }}>
                    プロジェクト会話へ戻る
                  </Link>
                )}{" "}
                {
                  <button
                    type="button"
                    disabled={loading || busy || unknown}
                    onClick={() => void refresh()}
                  >
                    最新の内容を読み直す
                  </button>
                }
              </aside>
            )}
            {readonly && (
              <p>所属プロジェクトが閲覧専用、または状態を確認できないため変更できません。</p>
            )}
            {value.proposal.project_id !== value.base.project_id && (
              <p>元の正本と改訂案の所属が異なるため承認できません。</p>
            )}
            {issue !== "processed" && !returned && (
              <section aria-label="承認前の確認">
                <h2>承認前の確認</h2>
                <p>
                  承認すると、この改訂案が新しい正本になり、元の正本『{value.base.title}
                  』はアーカイブ（読み取り専用）になります。Phase 1 では復元できません。
                </p>
              </section>
            )}
            {value.proposal.doc_status === "proposal" && issue !== "processed" && !returned && (
              <button
                type="button"
                disabled={!online || busy || loading || readonly || unknown || staleFacts}
                onClick={() => setArchive(true)}
              >
                この改訂案をアーカイブする
              </button>
            )}
            {archive && (
              <Dialog title="アーカイブの確認" close={() => setArchive(false)}>
                <p>
                  『{value.proposal.title}
                  』をアーカイブします。通常一覧・新規リンク候補・AI参照から除外されます。 Phase 1
                  では復元できません。
                </p>
                <button type="button" onClick={() => setArchive(false)}>
                  キャンセル
                </button>{" "}
                <button
                  type="button"
                  disabled={!online || readonly || loading || staleFacts}
                  onClick={() => void archiveProposal()}
                >
                  確定する
                </button>
              </Dialog>
            )}
            <p role="status">
              {busy ? (pending.current ? "承認を処理中…" : "アーカイブを処理中…") : message}
            </p>
            {unknown && (
              <button type="button" disabled={busy || loading} onClick={() => void reconcile()}>
                最新の状態を確認する
              </button>
            )}
            {returned && (
              <p>
                AI参照：{value.proposal.is_pinned_context ? "ON" : "OFF"}{" "}
                <Link to="/documents/$documentId" params={{ documentId }}>
                  新しい正本を開く
                </Link>{" "}
                <Link to="/documents/$documentId" params={{ documentId: value.base.id }}>
                  アーカイブされた旧版を確認する
                </Link>
              </p>
            )}
          </>
        )}
      </div>
      {value && issue !== "processed" && !returned && (
        <footer className="doc-review-actions">
          <label>
            <input
              type="checkbox"
              checked={!!value.base.is_pinned_context && inherit}
              disabled={!value.base.is_pinned_context || disabled}
              onChange={(e) => setInherit(e.target.checked)}
            />
            AI参照を新しい正本へ引き継ぐ
          </label>
          {!value.base.is_pinned_context && <small>元正本が OFF のため引き継ぎません。</small>}
          <div>
            <button type="button" disabled aria-describedby={rejectHint}>
              却下
            </button>
            <button
              type="button"
              className="doc-primary"
              disabled={disabled}
              onClick={() => void submit()}
            >
              正本として承認
            </button>
          </div>
          <small id={rejectHint}>却下は未対応です。アーカイブは別操作です。</small>
        </footer>
      )}
    </Surface>
  );
}
