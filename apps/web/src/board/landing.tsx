import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { Button } from "../components/ui/button";
import { ConversationApiError, fetchConversationDetail } from "../conversation/api";
import { getJobStatusPresentation } from "../conversation/labels";
import {
  type ApprovalLandingFailure,
  consumeApprovalLanding,
} from "../conversation/landing-feedback";
import { conversationSessionStore as session } from "../conversation/store";
import type { ConversationDetail, LandingRequest } from "../conversation/types";
import { confirmEmptyTail } from "./api";
import { syncRow } from "./pane";
import type { Destination } from "./types";

type BoardLanding = LandingRequest & {
  fromBoard: true;
  destination: Destination;
  boardApproval?: true;
};

function isApprovalLookup(target: Destination) {
  // The board payload has no structured proposal field. Identify the approval
  // entry, not a proposal body, until the exact confirmed message is read.
  return (
    target.projectId !== null &&
    !!target.messageId &&
    !target.row &&
    target.statusLabel === getJobStatusPresentation("waiting_approval").label
  );
}

export function buildLanding(
  target: Destination,
  thread?: ConversationDetail,
): BoardLanding | null {
  if (!target.messageId) {
    if (!thread?.root_message_id) return null;
    return {
      fromBoard: true,
      destination: target,
      messageId: thread.root_message_id,
    };
  }
  return {
    fromBoard: true,
    destination: target,
    ...(isApprovalLookup(target) ? { boardApproval: true } : {}),
    messageId: target.messageId,
    targetConversationId: target.conversationId,
    ...(thread?.root_message_id
      ? {
          threadConversationId: thread.id,
          rootMessageId: thread.root_message_id,
          threadDetail: thread,
          archivedHint: thread.is_archived === 1,
          titleHint: thread.title,
        }
      : {}),
  };
}

// プロジェクトをまたぐ S13 の遷移もラベルやメッセージを URL・永続領域に残さない。
type Open = (target: Destination) => void;
const active = new Map<string | null, { open: Open; cancel: () => void; ready: boolean }>();
let pending: Destination | null = null;
let dismiss: (() => void) | undefined;
let failureStillHere: (() => boolean) | undefined;
const returns = new WeakMap<Destination, () => void>();
let landingGeneration = 0;
const address = () => window.location.pathname + window.location.search + window.location.hash;
const canonical = (project: string | null) =>
  project === null ? "/" : `/projects/${encodeURIComponent(project)}`;

// 遷移拒否時は S13 が既に閉じており、新しい会話画面がマウントされる保証もない。
export function navigationFailure(
  target: Destination,
  retry: Open,
  back: () => void,
  stillHere?: () => boolean,
) {
  dismiss?.();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const clear = () => {
    if (dismiss !== clear) return;
    dismiss = undefined;
    failureStillHere = undefined;
    window.removeEventListener("popstate", clear);
    root.unmount();
    host.remove();
  };
  dismiss = clear;
  failureStillHere = stillHere;
  window.addEventListener("popstate", clear);
  root.render(
    <div role="alert" className="fixed inset-x-0 top-0 z-50 flex flex-wrap gap-2 bg-surface p-3">
      会話に移動できませんでした
      <button
        type="button"
        onClick={() => {
          clear();
          retry(target);
        }}
      >
        同じ対象で再試行
      </button>
      <button
        type="button"
        onClick={() => {
          clear();
          back();
        }}
      >
        元の表示に戻る
      </button>
    </div>,
  );
}

export function useGoToConversation() {
  const navigate = useNavigate();
  const router = useRouter();
  return navigationTo(
    navigate,
    (href) => router.history.push(href),
    () => router.history.location.href,
  );
}

export function navigationTo(
  navigate: ReturnType<typeof useNavigate>,
  restore?: (href: string) => void,
  location = address,
) {
  const go = (target: Destination) => {
    dismiss?.();
    const from = location();
    const path = from.split(/[?#]/)[0];
    const source = Array.from(active.keys()).find((id) => canonical(id) === path);
    const tab = source ? session.getWorkspaceState(source).activeTab : undefined;
    const back =
      returns.get(target) ??
      (() => {
        // Never navigate back over a later, unrelated route.
        const here = location();
        if (here !== canonical(target.projectId) && here !== from) return;
        if (source && tab) {
          if (tab === "board" || tab === "conversation") session.recordPaneInteraction(source, tab);
          session.setActiveTab(source, tab);
        }
        if (here !== from) restore?.(from);
      });
    returns.set(target, back);
    pending = null;
    for (const host of active.values()) host.cancel();
    const here = active.get(target.projectId);
    if (here?.ready && location() === canonical(target.projectId)) {
      here.open(target);
      return;
    }
    pending = target;
    const failed = () => {
      if (pending !== target) return;
      pending = null;
      if (location() === from || location() === canonical(target.projectId)) {
        navigationFailure(
          target,
          go,
          back,
          () => location() === from || location() === canonical(target.projectId),
        );
      }
    };
    try {
      const result = target.projectId
        ? navigate({ to: "/projects/$projectId", params: { projectId: target.projectId } })
        : navigate({ to: "/" });
      void result.then(() => {
        if (pending !== target) return;
        const next = active.get(target.projectId);
        if (next?.ready && location() === canonical(target.projectId)) {
          pending = null;
          next.open(target);
        }
      }, failed);
      window.setTimeout(failed, 15_000);
    } catch {
      failed();
    }
  };
  return go;
}

type Notice = { el: HTMLElement; text: string };

export function watchDestination(
  pane: HTMLElement,
  target: Destination,
  controller: AbortController,
  setNotice: (notice: Notice | null) => void,
  failure: () => void,
  tailSeq?: number,
) {
  const { signal } = controller;
  let frame = 0;
  let stable = 0;
  let retries = 0;
  const trace = (phase: string) => {
    if (!signal.aborted && pane.dataset.landingPhase !== phase) pane.dataset.landingPhase = phase;
  };
  trace("waiting-for-row");
  let settled = false;
  let syncing = false;
  let synced: HTMLElement | null = null;
  let refocusing = false;
  let emptyChecking = false;
  let emptyConfirmed = false;
  let focus: HTMLElement | null = null;
  let previous: HTMLElement | null = null;
  let previousHeight = -1;
  let oldText = "";
  const cleanup = () => {
    window.cancelAnimationFrame(frame);
    observer.disconnect();
    window.clearTimeout(deadline);
  };
  const fail = () => {
    if (signal.aborted || settled) return;
    trace("failed");
    controller.abort();
    failure();
  };
  const rows = () =>
    Array.from(pane.querySelectorAll<HTMLElement>('[data-row-kind="confirmed"]')).filter(
      (node) => node.dataset.conversation === target.conversationId && node.getClientRects().length,
    );
  const inspect = () => {
    if (signal.aborted) return;
    const candidates = rows();
    const tail = !target.messageId;
    const row = tail
      ? candidates.at(-1)
      : candidates.find((node) => node.dataset.messageId === target.messageId);
    if (!row) {
      if (tail && tailSeq === 0) {
        const composer = Array.from(pane.querySelectorAll<HTMLElement>("[data-testid]")).find(
          (node) => node.dataset.testid === `composer-input-${target.conversationId}`,
        );
        if (!composer?.getClientRects().length || emptyChecking) return;
        if (!emptyConfirmed) {
          emptyChecking = true;
          trace("sync-empty");
          void confirmEmptyTail(target.conversationId, signal).then((ok) => {
            emptyChecking = false;
            if (!ok) return fail();
            emptyConfirmed = true;
            schedule();
          }, fail);
          return;
        }
        if (previous !== composer) {
          previous = composer;
          composer.scrollIntoView({ block: "nearest" });
          schedule();
          return;
        }
        const bounds = pane.getBoundingClientRect();
        const rect = composer.getBoundingClientRect();
        if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return fail();
        settled = true;
        trace("empty-tail");
        cleanup();
      }
      return;
    }
    if (row.dataset.syncError === "true") return fail();
    if (tail && tailSeq !== undefined && Number(row.dataset.rowSeq) < tailSeq) return;
    if (synced && synced !== row) {
      // A replacement must establish its own sync proof, not inherit a detached row's.
      if (retries++ >= 2) return fail();
      if (focus) refocusing = true;
      focus = null;
      previous = null;
      synced = null;
      stable = 0;
    }
    if (!synced) {
      if (syncing) return;
      syncing = true;
      trace("sync-row");
      const sync = Promise.resolve().then(() => (signal.aborted ? false : syncRow(row)));
      void sync.then((ok) => {
        if (!ok) return fail();
        syncing = false;
        synced = row;
        schedule();
      }, fail);
      return;
    }
    if (row.dataset.ready !== "true") {
      trace("waiting-ready");
      return;
    }
    let item = row;
    if (target.row) {
      if (
        row.dataset.boardKind !== target.row ||
        row.dataset.rowJob !== target.jobId ||
        (target.row === "notice" && row.dataset.rowSeq !== String(target.serverSeq))
      )
        return fail();
    } else if (!tail) {
      const origin = Array.from(row.querySelectorAll<HTMLElement>("[data-board-job]")).find(
        (el) =>
          el.dataset.boardJob === target.jobId &&
          el.dataset.boardOrigin === target.messageId &&
          el.dataset.boardConversation === target.conversationId,
      );
      // 段1で完了済みの状態欄が省かれた場合は、同期済みの起点行をそのまま使う。
      if (origin) {
        if (origin.dataset.synced !== "true" || origin.dataset.stale !== "false") return;
        item = origin;
      }
    }
    if (!item.getClientRects().length) return;
    const view = item.closest<HTMLElement>("[data-sync-viewport]");
    if (previous !== item || previousHeight !== item.scrollHeight) {
      if (focus && previous && previous !== item && !previous.isConnected) {
        if (retries++ >= 2) return fail();
        refocusing = true;
        focus = null;
      }
      stable = 0;
      previous = item;
      previousHeight = item.scrollHeight;
      schedule();
      return;
    }
    if (!focus) {
      if (
        !tail &&
        refocusing &&
        document.activeElement !== document.body &&
        document.activeElement !== item
      )
        return fail();
      if (tail && view && view !== pane.querySelector("[data-sync-viewport]")) {
        view.scrollTop = view.scrollHeight;
      }
      item.scrollIntoView({ block: tail ? "end" : "nearest" });
      if (!tail) {
        item.tabIndex = -1;
        item.focus({ preventScroll: true });
      }
      focus = item;
      trace("focus-check");
      schedule();
      return;
    }
    const rect = item.getBoundingClientRect();
    const bounds = (view ?? pane).getBoundingClientRect();
    if (
      focus !== item ||
      (!tail && document.activeElement !== item) ||
      rect.bottom <= bounds.top ||
      rect.top >= bounds.bottom
    ) {
      // A row can be replaced/repositioned while the transcript settles. Never steal
      // focus from a user who has already chosen another control.
      if (
        retries++ >= 2 ||
        (!tail && document.activeElement !== document.body && document.activeElement !== item)
      )
        return fail();
      stable = 0;
      refocusing = true;
      focus = null;
      schedule();
      return;
    }
    if (++stable < 3) {
      schedule();
      return;
    }
    settled = true;
    trace("settled");
    window.clearTimeout(deadline);
    if (item === row) cleanup();
    else updateNotice();
  };
  const updateNotice = () => {
    const label = focus?.dataset.currentLabel;
    const el = focus?.querySelector<HTMLElement>("[data-board-notice]");
    const current =
      focus &&
      pane.contains(focus) &&
      focus.dataset.stale === "false" &&
      focus.dataset.synced === "true";
    const text =
      current && label && target.statusLabel && label !== target.statusLabel
        ? `状態が更新されました。現在の状態は「${label}」です`
        : "";
    if (oldText === text) return;
    oldText = text;
    setNotice(text && el ? { el, text } : null);
  };
  function schedule() {
    if (signal.aborted || frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      if (settled) updateNotice();
      else inspect();
    });
  }
  const observer = new MutationObserver(schedule);
  const deadline = window.setTimeout(fail, 15_000);
  observer.observe(pane, { childList: true, attributes: true, subtree: true });
  signal.addEventListener("abort", cleanup, { once: true });
  schedule();
}

export function useBoardLanding(
  project: string | null,
  owner: ConversationDetail | null,
  route: LandingRequest | null,
  setRequest: Dispatch<SetStateAction<LandingRequest | null>>,
  cancelOther?: () => void,
) {
  const pane = useRef<HTMLDivElement | null>(null);
  const current = useRef<AbortController | null>(null);
  const [failure, setFailure] = useState<{
    target: Destination;
    reason: ApprovalLandingFailure;
    approval: boolean;
  } | null>(null);
  const [checkingApproval, setCheckingApproval] = useState(false);
  const fail = useCallback(
    (target: Destination, reason: ApprovalLandingFailure = "lookup_failed", approval = false) => {
      setCheckingApproval(false);
      setFailure({ target, reason, approval });
    },
    [],
  );
  const [notice, setNotice] = useState<{ el: HTMLElement; text: string } | null>(null);
  const latest = useRef<LandingRequest | null>(null);
  const threadTail = useRef<ConversationDetail | null>(null);
  const watch = useCallback(
    (target: Destination, controller: AbortController, seq?: number) => {
      if (controller.signal.aborted) return;
      if (!pane.current) return fail(target);
      watchDestination(pane.current, target, controller, setNotice, () => fail(target), seq);
    },
    [fail],
  );
  const cancel = useCallback(() => {
    pending = null;
    dismiss?.();
    if (pane.current && current.current) pane.current.dataset.landingPhase = "cancelled";
    current.current?.abort();
    threadTail.current = null;
    current.current = null;
    setFailure(null);
    setCheckingApproval(false);
    setNotice(null);
    latest.current = null;
  }, []);

  const open = useCallback(
    async (target: Destination) => {
      cancel();
      cancelOther?.();
      setRequest(null);
      const controller = new AbortController();
      if (pane.current) {
        pane.current.dataset.landingGeneration = String(++landingGeneration);
        pane.current.dataset.landingPhase = "opening";
        pane.current.dataset.landingTarget = target.messageId ?? "";
        pane.current.dataset.landingSeq = String(target.serverSeq ?? "");
        pane.current.dataset.landingConversation = target.conversationId;
      }
      current.current = controller;
      const { signal } = controller;
      if (project) {
        session.recordPaneInteraction(project, "conversation");
        session.setActiveTab(project, "conversation");
      }
      if (!owner || project !== target.projectId) {
        fail(target, "not_found");
        return;
      }
      try {
        let thread: ConversationDetail | undefined;
        if (owner.id !== target.conversationId) {
          thread = await fetchConversationDetail(target.conversationId, signal);
          if (signal.aborted) return;
          if (
            thread.scope_type !== "thread" ||
            thread.id !== target.conversationId ||
            thread.parent_conversation_id !== owner.id ||
            thread.project_id !== project ||
            !thread.root_message_id
          ) {
            fail(target, "not_found");
            return;
          }
          // A visible parent can be stale even if thread metadata was just fetched.
          // For an unloaded old turn the existing transcript lookup remains authoritative.
          const parents = pane.current?.querySelectorAll<HTMLElement>(
            '[data-row-kind="confirmed"]',
          );
          const root =
            parents &&
            Array.from(parents).find(
              (node) =>
                node.dataset.conversation === owner.id &&
                node.dataset.messageId === thread?.root_message_id,
            );
          if (root) {
            const ok = await syncRow(root);
            if (signal.aborted) return;
            if (!ok) {
              if (pane.current) pane.current.dataset.landingPhase = "parent-sync-failure";
              fail(target);
              return;
            }
          }
        }
        // Re-opening S13 from a loaded notice must not start a second competing
        // transcript lookup/scroll. Still do the per-turn sync and all identity checks.
        const mounted = pane.current?.querySelectorAll<HTMLElement>('[data-row-kind="confirmed"]');
        if (
          !thread &&
          target.row &&
          target.messageId &&
          mounted &&
          Array.from(mounted).some(
            (row) =>
              row.dataset.conversation === target.conversationId &&
              row.dataset.messageId === target.messageId &&
              row.getClientRects().length,
          )
        ) {
          watch(target, controller);
          return;
        }
        const request = buildLanding(target, thread);
        if (!target.messageId) {
          session.updateViewState(target.conversationId, (prev) => ({
            ...prev,
            followTail: true,
            anchorMessageId: null,
            anchorOffsetPx: 0,
          }));
          threadTail.current = thread ?? null;
        }
        if (request) {
          latest.current = request;
          setCheckingApproval(request.boardApproval === true);
          setRequest(request);
          window.setTimeout(() => {
            if (signal.aborted || latest.current !== request) return;
            latest.current = null;
            if (pane.current) pane.current.dataset.landingPhase = "request-timeout";
            controller.abort();
            setRequest((prev) => (prev === request ? null : prev));
            fail(target, "lookup_failed", request.boardApproval === true);
          }, 15_000);
        } else {
          const detail = await fetchConversationDetail(owner.id, signal);
          if (signal.aborted) return;
          if (detail.id !== owner.id || detail.project_id !== project)
            return fail(target, "not_found");
          watch(target, controller, detail.last_server_seq);
        }
      } catch (error) {
        if (!signal.aborted)
          fail(
            target,
            error instanceof ConversationApiError && error.status === 404
              ? "not_found"
              : "lookup_failed",
          );
      }
    },
    [cancel, cancelOther, fail, owner, project, setRequest, watch],
  );

  useLayoutEffect(() => {
    current.current?.abort();
    latest.current = null;
    setFailure(null);
    setNotice(null);
    if (route) pending = null;
    // A rejected navigation may already have mounted its destination.
    if (route || !failureStillHere?.()) dismiss?.();
    return () => current.current?.abort();
  }, [route]);

  useLayoutEffect(() => {
    const host = { open, cancel, ready: !!owner && !route };
    active.set(project, host);
    // StrictMode の仮マウントで pending を消費しない。
    queueMicrotask(() => {
      if (active.get(project) !== host || !host.ready || pending?.projectId !== project) return;
      const target = pending;
      pending = null;
      void open(target);
    });
    return () => {
      active.delete(project);
    };
  }, [project, owner, open, cancel, route]);

  const finish = (request: LandingRequest, ok: boolean) => {
    if (!("fromBoard" in request)) return;
    const { destination } = request as BoardLanding;
    const controller = current.current;
    if (!controller || controller.signal.aborted || latest.current !== request) return;
    latest.current = null;
    const outcome = consumeApprovalLanding(request);
    setCheckingApproval(false);
    if (!ok) {
      if (pane.current) pane.current.dataset.landingPhase = "route-failure";
      controller.abort();
      fail(
        destination,
        outcome === "not_found" ? "not_found" : "lookup_failed",
        "boardApproval" in request && request.boardApproval === true,
      );
      return;
    }
    if (outcome === "proposal") {
      if (pane.current) pane.current.dataset.landingPhase = "settled";
      // reach already verified focus on this exact card. The legacy row watcher
      // would request the same turn again and could replace the card focus.
      setRequest((prev) => (prev === request ? null : prev));
      return;
    }
    const thread = threadTail.current;
    if (!destination.messageId && owner && thread?.root_message_id) {
      session.clearThreadPosition(thread.id);
      session.expandThread(owner.id, {
        verifiedParent: true,
        threadConversationId: thread.id,
        rootMessageId: thread.root_message_id,
        title: thread.title,
        isArchived: thread.is_archived === 1,
      });
      watch(destination, controller, thread.last_server_seq);
      return;
    }
    watch(destination, controller);
  };

  return {
    pane,
    cancel,
    finish,
    feedback: failure ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {failure.approval
          ? failure.reason === "not_found"
            ? "対象の整理案を特定できませんでした"
            : "整理案を取得できませんでした"
          : "会話の該当箇所を取得できませんでした"}
        <Button size="sm" onClick={() => void open(failure.target)}>
          同じ対象で再試行
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const back = returns.get(failure.target);
            cancel();
            setRequest(null);
            if (back) back();
            else if (project) {
              session.recordPaneInteraction(project, "board");
              session.setActiveTab(project, "board");
            }
          }}
        >
          {failure.approval ? "ボードに戻る" : "元の表示に戻る"}
        </Button>
      </div>
    ) : checkingApproval ? (
      <p role="status">整理案の対象を確認中…</p>
    ) : notice ? (
      createPortal(<span role="status">{notice.text}</span>, notice.el)
    ) : null,
  };
}
