import { useNavigate } from "@tanstack/react-router";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "../components/ui/button";
import { fetchConversationDetail } from "../conversation/api";
import { conversationSessionStore as session } from "../conversation/store";
import type { ConversationDetail, LandingRequest } from "../conversation/types";
import type { Destination } from "./types";

type BoardLanding = LandingRequest & { fromBoard: true; destination: Destination };

export function buildLanding(
  target: Destination,
  thread?: ConversationDetail,
): BoardLanding | null {
  if (!target.messageId) return null;
  return {
    fromBoard: true,
    destination: target,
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
const active = new Map<string | null, Open>();
let pending: Destination | null = null;

export function useGoToConversation() {
  const navigate = useNavigate();
  return (target: Destination) => {
    const open = active.get(target.projectId);
    pending = null;
    if (open) return open(target);
    pending = target;
    const navigation = target.projectId
      ? navigate({ to: "/projects/$projectId", params: { projectId: target.projectId } })
      : navigate({ to: "/" });
    void navigation.catch(() => {
      if (pending === target) pending = null;
    });
  };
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
  const [failure, setFailure] = useState<Destination | null>(null);
  const [notice, setNotice] = useState<{ el: HTMLElement; text: string } | null>(null);
  const latest = useRef<LandingRequest | null>(null);
  const cancel = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setFailure(null);
    setNotice(null);
    latest.current = null;
  }, []);

  const open = useCallback(
    async (target: Destination) => {
      cancel();
      cancelOther?.();
      setRequest(null);
      const controller = new AbortController();
      current.current = controller;
      const { signal } = controller;
      if (project) {
        session.recordPaneInteraction(project, "conversation");
        session.setActiveTab(project, "conversation");
      }
      if (!owner || project !== target.projectId) {
        setFailure(target);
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
            setFailure(target);
            return;
          }
        }
        const request = buildLanding(target, thread);
        if (request) {
          latest.current = request;
          setRequest(request);
        } else {
          // 起点なし。スレッドを開く場合もジョブへの到達とは扱わない。
          session.updateViewState(target.conversationId, (prev) => ({
            ...prev,
            followTail: true,
            anchorMessageId: null,
            anchorOffsetPx: 0,
          }));
          if (thread?.root_message_id) {
            session.clearThreadPosition(thread.id);
            session.expandThread(owner.id, {
              verifiedParent: true,
              threadConversationId: thread.id,
              rootMessageId: thread.root_message_id,
              title: thread.title,
              isArchived: thread.is_archived === 1,
            });
            setRequest({ messageId: thread.root_message_id });
          } else {
            requestAnimationFrame(() => {
              if (signal.aborted) return;
              const view = pane.current?.querySelector<HTMLElement>("[data-sync-viewport]");
              if (view) view.scrollTop = view.scrollHeight;
            });
          }
        }
      } catch {
        if (!signal.aborted) setFailure(target);
      }
    },
    [cancel, cancelOther, owner, project, setRequest],
  );

  useLayoutEffect(() => {
    active.set(project, open);
    if (owner && pending?.projectId === project) {
      const target = pending;
      pending = null;
      void open(target);
    } else if (pending && pending.projectId !== project) pending = null;
    return () => {
      active.delete(project);
    };
  }, [project, owner, open]);

  // 新しい経路が確定したら古い非同期処理からのフォーカス移動を無効にする。
  useLayoutEffect(() => {
    if (route) cancel();
    return () => current.current?.abort();
  }, [route, cancel]);

  const finish = (request: LandingRequest, ok: boolean) => {
    if (!("fromBoard" in request)) return;
    const { destination } = request as BoardLanding;
    const controller = current.current;
    if (!controller || controller.signal.aborted || latest.current !== request) return;
    latest.current = null;
    if (!ok) {
      setFailure(destination);
      return;
    }
    if (!destination.jobId) return;
    // T-23 が範囲取得・展開・行への着地を終えたあと同一行の正しいジョブを選択。
    requestAnimationFrame(() => {
      if (controller.signal.aborted || !pane.current) return;
      const item = Array.from(pane.current.querySelectorAll<HTMLElement>("[data-board-job]")).find(
        (el) =>
          el.dataset.boardJob === destination.jobId &&
          el.dataset.boardOrigin === destination.messageId &&
          el.dataset.boardConversation === destination.conversationId,
      );
      if (!item || item.dataset.stale === "true") {
        setFailure(destination);
        return;
      }
      item.scrollIntoView({ block: "nearest" });
      item.focus({ preventScroll: true });
      const label = item.dataset.currentLabel;
      if (label && destination.statusLabel && label !== destination.statusLabel) {
        const el = item.querySelector<HTMLElement>("[data-board-notice]");
        if (el) setNotice({ el, text: `状態が更新されました。現在の状態は「${label}」です` });
      }
    });
  };

  return {
    pane,
    cancel,
    finish,
    feedback: failure ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        会話の該当箇所を取得できませんでした
        <Button size="sm" onClick={() => void open(failure)}>
          同じ対象で再試行
        </Button>
        {project && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              cancel();
              setRequest(null);
              session.recordPaneInteraction(project, "board");
              session.setActiveTab(project, "board");
            }}
          >
            元の表示に戻る（ボードに戻る）
          </Button>
        )}
      </div>
    ) : notice ? (
      createPortal(<span role="status">{notice.text}</span>, notice.el)
    ) : null,
  };
}
