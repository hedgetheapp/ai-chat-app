import type { OutboxEngine } from "../lib/outbox";
import { fetchConversationDetail, fetchConversations } from "./api";
import type { ApprovalLandingFailure } from "./landing-feedback";
import { isBoardApprovalRequest } from "./landing-feedback";
import { proposalFromResponse } from "./proposal";
import { captureScrollPosition } from "./scroll-position";
import { conversationSessionStore } from "./store";
import { conversationSession } from "./sync-session";
import type { ConversationDetail, LandingRequest } from "./types";

export function matchesThread(
  thread: ConversationDetail,
  parent: string,
  project: string | null,
  root?: string,
) {
  return (
    thread.scope_type === "thread" &&
    thread.parent_conversation_id === parent &&
    thread.id !== parent &&
    thread.project_id === project &&
    !!thread.root_message_id &&
    (!root || thread.root_message_id === root)
  );
}

type Destination = {
  id: string;
  kind: "local" | "confirmed";
  messageId: string;
  requiresProposal?: true;
};

export async function locate(
  engine: OutboxEngine,
  parent: string,
  project: string | null,
  request: LandingRequest,
  signal: AbortSignal,
  beforeExpand?: (id: string) => void,
  onMissing?: (reason: ApprovalLandingFailure) => void,
): Promise<Destination | null> {
  if (signal.aborted) return null;
  const { messageId, rootMessageId } = request;
  const target = request.threadConversationId ?? request.targetConversationId;
  const kind = request.purpose === "403" ? "local" : "confirmed";
  const session = conversationSession(engine, parent);
  const finish = (id: string, source: typeof session): Destination => {
    if (isBoardApprovalRequest(request)) {
      const row = source
        .snapshot()
        .displayState.rows.find(
          (candidate) => candidate.kind === "confirmed" && candidate.message_id === messageId,
        );
      if (row?.kind === "confirmed" && proposalFromResponse(row.message))
        return { id, kind, messageId, requiresProposal: true };
    }
    return { id, kind, messageId };
  };
  const missing = (source: typeof session) => {
    if (!signal.aborted) onMissing?.(source.snapshot().syncError ? "lookup_failed" : "not_found");
    return null;
  };
  if (!target || target === parent) {
    if (await session.probe(messageId, kind, signal)) return finish(parent, session);
    if (target || signal.aborted || session.snapshot().syncError) return missing(session);
  } else if (kind === "confirmed" && (!(await session.request()) || signal.aborted)) {
    return missing(session);
  }
  if (kind === "local" && target && target !== parent && !request.threadDetail) {
    // 既にこの親で照合済みの子に限る。永続化された展開ヒントだけでは不十分。
    const view = conversationSessionStore.getViewState(parent);
    const root = Object.entries(view.expandedThreads).find(
      ([id, entry]) =>
        entry.threadConversationId === target &&
        (!rootMessageId || rootMessageId === id) &&
        (entry.verifiedParent ||
          session.snapshot().threadReplyCounts[id]?.conversation_id === target) &&
        session
          .snapshot()
          .displayState.rows.some((r) => r.kind === "confirmed" && r.message_id === id),
    )?.[0];
    if (
      root &&
      conversationSession(engine, target)
        .snapshot()
        .displayState.rows.some((row) => row.kind === "local" && row.message_id === messageId)
    ) {
      beforeExpand?.(target);
      return { id: target, kind, messageId };
    }
  }
  const threads = request.threadDetail
    ? [request.threadDetail]
    : target
      ? [await fetchConversationDetail(target, signal)]
      : await fetchConversations({ parentConversationId: parent }, signal);
  for (const thread of threads) {
    if (signal.aborted) return null;
    const root = thread.root_message_id;
    if (
      !root ||
      (target && target !== thread.id) ||
      !matchesThread(thread, parent, project, rootMessageId)
    )
      continue;
    const hasRoot = () =>
      session
        .snapshot()
        .displayState.rows.some((r) => r.kind === "confirmed" && r.message_id === root);
    if (kind === "local" && !hasRoot()) {
      if (!(await session.request()) || signal.aborted) return null;
    }
    if (!hasRoot()) continue;
    const child = conversationSession(engine, thread.id);
    if (!(await child.probe(messageId, kind, signal))) {
      if (isBoardApprovalRequest(request) && child.snapshot().syncError) return missing(child);
      continue;
    }
    if (signal.aborted || !hasRoot()) return null;
    beforeExpand?.(thread.id);
    conversationSessionStore.expandThread(parent, {
      verifiedParent: true,
      threadConversationId: thread.id,
      rootMessageId: root,
      title: thread.title.trim() || request.titleHint || "スレッド",
      isArchived: thread.is_archived === 1 || thread.project_is_archived || !!request.archivedHint,
    });
    return finish(thread.id, child);
  }
  return missing(session);
}

function frame() {
  return new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
}

const highlights = new WeakMap<HTMLElement, () => void>();

export async function reach(
  list: HTMLElement | null,
  destination: Destination,
  signal: AbortSignal,
  onProposal?: () => void,
) {
  if (!list || signal.aborted) return false;
  const viewport = list.closest<HTMLElement>("[data-sync-viewport]") ?? list;
  const current = () =>
    Array.from(list.querySelectorAll<HTMLElement>("[data-row-kind]")).find(
      (node) =>
        node.dataset.messageId === destination.messageId &&
        node.dataset.rowKind === destination.kind &&
        node.dataset.conversation === destination.id,
    );

  // 展開・再描画を待つ。親の中に子の行と状態欄も含まれるため、必ず最寄りの行を確認。
  await frame();
  if (signal.aborted) return false;
  const row = current();
  if (!row?.isConnected) return false;
  const status = Array.from(
    row.querySelectorAll<HTMLElement>(
      '[data-testid^="job-status-bar-"], [data-testid^="thinking-bar-"]',
    ),
  ).find((node) => node.closest("[data-row-kind]") === row);
  // Never cross into an expanded child or a different proposal.
  const proposal = Array.from(row.querySelectorAll<HTMLElement>("[data-proposal-heading]")).find(
    (node) =>
      node.closest("[data-row-kind]") === row &&
      node.dataset.proposalHeading === destination.messageId,
  );
  if (destination.requiresProposal && !proposal) return false;
  const target = proposal ?? status ?? row;
  highlights.get(viewport)?.();
  let timer: number | undefined;
  const clear = () => {
    window.clearTimeout(timer);
    row.classList.remove("ring-2", "ring-accent");
    if (!proposal) target.removeAttribute("tabindex");
    highlights.delete(viewport);
    signal.removeEventListener("abort", clear);
  };
  highlights.set(viewport, clear);
  signal.addEventListener("abort", clear, { once: true });
  row.classList.add("ring-2", "ring-accent");
  target.tabIndex = -1;
  target.scrollIntoView({ block: "center", behavior: "auto" });
  target.focus({ preventScroll: true });
  await frame();
  if (highlights.get(viewport) !== clear) return false;
  const rect = target.getBoundingClientRect();
  const nearest = target.closest<HTMLElement>("[data-sync-viewport]") ?? viewport;
  let left = Math.max(0, rect.left);
  let right = Math.min(window.innerWidth, rect.right);
  let top = Math.max(0, rect.top);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  // A child can be in its own scroll frame and clipped by the parent conversation.
  for (
    let frame: HTMLElement | null = nearest;
    frame;
    frame = frame.parentElement?.closest<HTMLElement>("[data-sync-viewport]") ?? null
  ) {
    const bounds = frame.getBoundingClientRect();
    const innerTop = bounds.top + frame.clientTop;
    const innerLeft = bounds.left + frame.clientLeft;
    left = Math.max(left, innerLeft);
    right = Math.min(right, frame.clientWidth ? innerLeft + frame.clientWidth : bounds.right);
    top = Math.max(top, innerTop);
    bottom = Math.min(bottom, frame.clientHeight ? innerTop + frame.clientHeight : bounds.bottom);
  }
  const visible = bottom > top && right > left;
  if (signal.aborted || !visible || current() !== row || document.activeElement !== target) {
    clear();
    return false;
  }
  // scrollIntoView が移動不要でも旧アンカーに戻らないように現在位置で引き継ぐ。
  if (nearest !== viewport || nearest.parentElement?.closest("[data-sync-viewport]")) {
    const position = captureScrollPosition(nearest);
    if (position) conversationSessionStore.setThreadPosition(destination.id, position);
    else conversationSessionStore.clearThreadPosition(destination.id);
  }
  signal.removeEventListener("abort", clear);
  timer = window.setTimeout(clear, 2200);
  if (proposal) onProposal?.();
  return true;
}
