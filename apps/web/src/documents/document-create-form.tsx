import { Link, useBlocker, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRegisterUnsavedChanges } from "../frame/unsaved-changes-context";
import { Refusal } from "../tasks/api";
import { CloseConfirmDialog } from "../windows/close-confirm-dialog";
import type { WindowContentProps } from "../windows/types";
import { Editor } from "./document-editor";
import { listing, write } from "./documents-api";
// Route transitions resolve their original destination; local cancellations have no route to replay.
export function useDocumentLeave(
  dirty: () => boolean,
  save: () => Promise<boolean>,
  routeEnabled = true,
  waitForSave = false,
  captureRouteDiscard?: () => () => boolean,
  canOfferSave = true,
) {
  const [local, setLocal] = useState<(() => void) | null>(null);
  const [routePending, setRoutePending] = useState(false);
  const resolveRoute = useRef<((blocked: boolean) => void) | null>(null);
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  const captureNow = useRef(captureRouteDiscard);
  captureNow.current = captureRouteDiscard;
  const routeDiscard = useRef<(() => boolean) | undefined>(undefined);
  const beforeUnload = useCallback(() => dirtyNow.current(), []);
  const shouldBlock = useCallback(() => {
    // Keep the first destination while the user decides or while a POST is in flight.
    if (resolveRoute.current) return true;
    if (!dirtyNow.current()) return false;
    return new Promise<boolean>((resolve) => {
      routeDiscard.current = captureNow.current?.();
      resolveRoute.current = resolve;
      setRoutePending(true);
    });
  }, []);
  useBlocker({
    disabled: !routeEnabled,
    shouldBlockFn: shouldBlock,
    enableBeforeUnload: beforeUnload,
  });
  useEffect(
    () => () => {
      resolveRoute.current?.(true);
      resolveRoute.current = null;
      routeDiscard.current = undefined;
    },
    [],
  );
  function finishRoute(leave: boolean) {
    const resolve = resolveRoute.current;
    if (!resolve) return false;
    resolveRoute.current = null;
    routeDiscard.current = undefined;
    setRoutePending(false);
    resolve(!leave);
    return true;
  }
  function finish(leave: boolean) {
    if (local) {
      setLocal(null);
      if (leave) local();
    } else {
      finishRoute(leave);
    }
  }
  return {
    finishRoute,
    routePending,
    waitingToLeave: routePending && waitForSave,
    ask: (fn: () => void) => {
      if (dirty()) setLocal(() => fn);
      else fn();
    },
    dialog: (
      <CloseConfirmDialog
        request={
          local || (routePending && !waitForSave)
            ? { key: "note:edit", title: "ノート", hasSaveHandler: canOfferSave }
            : null
        }
        onCancel={() => finish(false)}
        onDiscard={() => {
          // Local selection owns its own discard callback. A route must discard
          // the same scoped draft, not a newer edit or an unresolved write.
          finish(local || !routeDiscard.current ? true : routeDiscard.current());
        }}
        onSaveAndClose={async () => {
          if (!(await save())) return false;
          finish(true);
          return true;
        }}
      />
    ),
  };
}
export function CreateForm({
  locked = false,
  project,
  name,
  cancel,
  seed,
  pane,
  transferred,
  onOpenCreated,
  placement,
  ordinaryOnly = false,
}: {
  locked?: boolean;
  placement?: {
    target: HTMLElement | null;
    provedReadOnly?: boolean;
    retain: (keep: boolean) => void;
    refuse: () => void;
    canSaveHidden: () => boolean;
    confirmHidden: (signal: AbortSignal) => Promise<boolean>;
  };
  onOpenCreated?: (id: string) => void;
  ordinaryOnly?: boolean;
  transferred?: () => void;
  project: string | null;
  name: string;
  cancel: () => void;
  seed?: { title: string; body: string };
  pane?: Pick<WindowContentProps, "dirtyId" | "registerSaveHandler">;
}) {
  const [title, T] = useState(seed?.title ?? ""),
    [body, B] = useState(seed?.body ?? ""),
    [kind, K] = useState(project ? "project_note" : "standalone"),
    [status, S] = useState("draft"),
    [busy, L] = useState(false),
    [directSavePending, setDirectSavePending] = useState(false),
    [error, E] = useState(""),
    [unknown, U] = useState(false),
    [match, found] = useState<string | null>(null);
  const id = useRef(""),
    lock = useRef(false),
    done = useRef(false),
    live = useRef(true),
    probe = useRef<AbortController | null>(null),
    paneSave = useRef<() => Promise<boolean>>(async () => false),
    pos = useRef({ a: 0, z: 0, top: 0 }),
    navigate = useNavigate();
  const formId = useId();
  const notice = (noteId: string) => {
    window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id: noteId } }));
  };
  const dirty = !!(
    title ||
    body ||
    status !== "draft" ||
    kind !== (project ? "project_note" : "standalone")
  );
  useRegisterUnsavedChanges(
    pane?.dirtyId ??
      (onOpenCreated ? `doc-new:${project ?? ""}:${formId}` : `doc-new:${project ?? ""}`),
    dirty && !done.current,
  );
  const edits = useRef(0);
  const leave = useDocumentLeave(
    () => !done.current && dirty,
    () => save(false),
    true,
    directSavePending,
    placement
      ? () => {
          const version = edits.current;
          return () => {
            if (version !== edits.current || lock.current) return false;
            cancel();
            return true;
          };
        }
      : undefined,
    !placement || !locked || placement.canSaveHidden(),
  );
  useLayoutEffect(() => {
    // A confirmed hidden POST can make the form clean before the dialog's
    // awaited continuation resumes the held navigation. Keep that resolver alive.
    placement?.retain(leave.routePending || (!done.current && (dirty || busy || unknown)));
  });
  paneSave.current = () => (done.current ? Promise.resolve(true) : save(false));
  const register = pane?.registerSaveHandler;
  useEffect(() => register?.(() => paneSave.current()), [register]);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      probe.current?.abort();
    };
  }, []);
  const edit = () => {
    edits.current++;
    id.current = "";
    done.current = false;
    found(null);
    U(false);
    E("");
  };
  async function save(open = true) {
    const hidden = locked && !open && placement?.canSaveHidden() === true;
    if ((locked && !hidden) || lock.current || done.current || !title.trim()) return false;
    lock.current = true;
    L(true);
    if (open) setDirectSavePending(true);
    E("");
    try {
      if (hidden && placement) {
        const ctl = new AbortController();
        probe.current = ctl;
        // The closed pane has no current list reader. Read both the concrete
        // membership/write gate and scoped list before sending, then check owner again.
        try {
          if (!(await placement.confirmHidden(ctl.signal))) return false;
          if (ctl.signal.aborted || !live.current || !placement.canSaveHidden()) return false;
          const rows = await listing(project, false, ctl.signal);
          if (new Set(rows.map((d) => d.id)).size !== rows.length) return false;
        } catch (e) {
          if (live.current && e instanceof Refusal && (e.status === 401 || e.status === 403))
            placement.refuse();
          return false;
        } finally {
          if (probe.current === ctl) probe.current = null;
        }
        if (ctl.signal.aborted || !live.current || !placement.canSaveHidden()) return false;
      }
      if (!id.current) id.current = crypto.randomUUID();
      const operation_id = id.current;
      const d = await write("documents", "POST", {
        operation_id,
        title,
        content_md: body,
        project_id: project,
        doc_kind: kind,
        doc_status: status,
      });
      // The write is confirmed even if its original surface has since unmounted.
      if (placement && !live.current) return false;
      notice(d.id);
      if (!live.current) return false;
      done.current = true;
      if (placement) {
        T("");
        B("");
      }
      transferred?.();
      if (open) {
        found(d.id);
        try {
          // A held shell navigation takes precedence over opening the newly created note.
          if (!leave.finishRoute(true)) {
            if (onOpenCreated) onOpenCreated(d.id);
            else await navigate({ to: "/documents/$documentId", params: { documentId: d.id } });
          }
        } catch {
          E("保存は確認済みです。作成済みの文書を開いてください。");
        }
      }
      return true;
    } catch (e) {
      if (!live.current) return false;
      U(!(e instanceof Refusal));
      E(
        e instanceof Refusal
          ? `作成できませんでした：${e.code}`
          : "作成できたか確認できません。同じ入力で再試行できます。",
      );
      return false;
    } finally {
      lock.current = false;
      if (live.current) {
        L(false);
        if (open) setDirectSavePending(false);
      }
    }
  }
  async function checkList() {
    if (!unknown || lock.current || !id.current) return;
    lock.current = true;
    L(true);
    const ctl = new AbortController();
    probe.current = ctl;
    try {
      const rows = await listing(project, false, ctl.signal);
      if (!live.current) return;
      const result = rows.find(
        (d) =>
          d.title === title &&
          d.content_md === body &&
          d.doc_kind === kind &&
          d.doc_status === status,
      );
      E(
        result
          ? "同じ内容の文書はありますが、今回の作成かは確認できていません。同じ入力で再試行できます。"
          : "一覧ではまだ確認できません。同じ入力で再試行できます。",
      );
    } catch (e) {
      if (!live.current || ctl.signal.aborted) return;
      if (e instanceof Refusal && (e.status === 401 || e.status === 403)) {
        U(false);
        E(`一覧の確認が拒否されました：${e.code}`);
        placement?.refuse();
      } else E("一覧を取得できず、まだ確認できません。");
    } finally {
      if (probe.current === ctl) probe.current = null;
      lock.current = false;
      if (live.current) L(false);
    }
  }
  const surface = (
    <section className="doc">
      {!placement && leave.dialog}
      <h2>新規ノート</h2>
      {locked && <p>このプロジェクトは閲覧専用です。入力内容は保持しています。</p>}
      <p>所属：{name}</p>
      <fieldset disabled={busy || locked}>
        <legend>種別</legend>
        {project
          ? (ordinaryOnly ? ["project_note"] : ["project_note", "project_primary"]).map((v, i) => (
              <label key={v}>
                <input
                  type="radio"
                  checked={v === kind}
                  onChange={() => {
                    edit();
                    K(v);
                  }}
                />
                {i ? "主要資料" : "一般ノート"}
              </label>
            ))
          : "未所属ノート"}
      </fieldset>
      <fieldset disabled={busy || locked}>
        <legend>保存時の状態</legend>
        {["draft", "canonical"].map((v, i) => (
          <label key={v}>
            <input
              type="radio"
              checked={v === status}
              onChange={() => {
                edit();
                S(v);
              }}
            />
            {i ? "正本として保存" : "下書きとして保存"}
          </label>
        ))}
      </fieldset>
      <p role="status">
        {leave.waitingToLeave
          ? "送信中です。結果が返るまで画面の移動を待っています。"
          : error || (busy ? "送信中" : "")}
      </p>
      {unknown && !match && (
        <button type="button" disabled={busy} onClick={() => void checkList()}>
          一覧で確認する
        </button>
      )}
      {match &&
        (onOpenCreated ? (
          <button
            type="button"
            disabled={locked}
            onClick={() => {
              if (!leave.finishRoute(true)) onOpenCreated(match);
            }}
          >
            作成済みの文書を開く
          </button>
        ) : (
          <Link to="/documents/$documentId" params={{ documentId: match }}>
            作成済みの文書を開く
          </Link>
        ))}
      <button type="button" disabled={busy} onClick={() => leave.ask(cancel)}>
        キャンセル
      </button>
      {!placement?.provedReadOnly && (
        <button
          type="button"
          disabled={busy || locked || !!match || !title.trim()}
          onClick={() => void save()}
        >
          保存
        </button>
      )}
      <Editor
        title={title}
        body={body}
        disabled={busy}
        readOnly={locked}
        position={pos.current}
        update={(t, b) => {
          edit();
          T(t);
          B(b);
        }}
      />
    </section>
  );
  return placement ? (
    <>
      {leave.dialog}
      {placement.target && createPortal(surface, placement.target)}
    </>
  ) : (
    surface
  );
}
