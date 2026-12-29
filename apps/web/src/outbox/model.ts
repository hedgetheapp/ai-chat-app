import type { ProjectSummary } from "../frame";
import {
  isPendingOutboxState,
  type OutboxEntry,
  type OutboxSnapshot,
  type OutboxStorageStatus,
} from "../lib/outbox";
import { isFingerprintConflict } from "../lib/outbox/fingerprint-conflict";
import type { OutboxConversationSummary, OutboxMemberSummary } from "./api";

export type ConversationRouteTarget =
  | { readonly to: "/" }
  | { readonly to: "/projects/$projectId"; readonly params: { readonly projectId: string } };

export interface ResolvedConversationInfo {
  readonly label: string;
  readonly target: ConversationRouteTarget | null;
}

export interface ResolvedMemberInfo {
  readonly label: string;
  readonly isArchived: boolean;
  readonly found: boolean;
}

export interface PendingSummaryBreakdown {
  readonly total: number;
  readonly failedPermanent: number;
  readonly retryWaiting: number;
  readonly pausedAuth: number;
  readonly sending: number;
  readonly untried: number;
}

export interface OutboxConversationGroup {
  readonly conversationId: string;
  readonly entries: readonly OutboxEntry[];
  readonly hasFailedPermanent: boolean;
  readonly headFailedPermanent: boolean;
  readonly headBackoffWaiting: boolean;
  readonly headEnqueueSeq: number;
}

export interface OutboxGlobalPauseState {
  readonly isAuthPaused: boolean;
  readonly isRateLimited: boolean;
  readonly rateLimitUntil: number | null;
  readonly isProlongedPaused: boolean;
  readonly hasAnyGlobalPause: boolean;
}

export type OutboxEntryOperationKind = "cancel" | "replace";

export interface OutboxEntryOperation {
  readonly kind: OutboxEntryOperationKind;
  readonly token: number;
  readonly draftGeneration: number | null;
}

export interface OutboxEditDraft {
  readonly messageId: string;
  readonly conversationId: string;
  readonly enqueueSeq: number;
  readonly originalContent: string;
  readonly originalRecipientIds: readonly string[];
  readonly draftContent: string;
  readonly draftRecipientIds: readonly string[];
  readonly feedback: string | null;
  readonly generation: number;
}

/**
 * 行の宛先 ID を順序付きで取り出す（U-23：全経路で宛先配列を維持する）。
 */
export function entryRecipientIds(entry: OutboxEntry): readonly string[] {
  return entry.request.recipients.map((recipient) => recipient.member_id);
}

export function sameRecipientIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const UNREADABLE_STORAGE_STATUSES: ReadonlySet<OutboxStorageStatus> = new Set([
  "unavailable",
  "read_error",
  "migration_failed",
  "upgrade_blocked",
]);

/**
 * IDB が読み取り不可（一覧を表示できない状態）かどうか。
 */
export function isStorageUnreadable(status: OutboxStorageStatus): boolean {
  return UNREADABLE_STORAGE_STATUSES.has(status);
}

/**
 * 保存領域の消失状態かどうか。
 */
export function isStorageEvicted(snapshot: OutboxSnapshot): boolean {
  return snapshot.storageStatus === "storage_evicted" || snapshot.meta?.storage_evicted === true;
}

/**
 * 未達件数が利用可能かどうか（エンジンの computePendingCount と同条件＋meta.storage_evicted・判断変更4）。
 */
export function isPendingCountAvailable(snapshot: OutboxSnapshot): boolean {
  if (isStorageUnreadable(snapshot.storageStatus)) return false;
  if (isStorageEvicted(snapshot)) return false;
  if (snapshot.meta === null) return false;
  return true;
}

/**
 * 変更系操作（取り消し・修正して再送・再開）が実行可能か（判断9）。
 */
export function canMutateOutbox(snapshot: OutboxSnapshot): boolean {
  if (snapshot.readOnly) return false;
  if (snapshot.lockStatus === "unavailable") return false;
  if (snapshot.storageStatus === "version_outdated") return false;
  if (isStorageUnreadable(snapshot.storageStatus)) return false;
  return true;
}

/**
 * 書込不可の理由を返す。書込可能な場合は null。
 */
export function getMutateBlockedReason(snapshot: OutboxSnapshot): string | null {
  if (snapshot.storageStatus === "version_outdated") {
    return "アプリの更新により、このタブでの書き込みを停止しています。ページを再読み込みしてください。";
  }
  if (snapshot.lockStatus === "unavailable") {
    return "このブラウザ環境では複数タブ間の送信調停（Web Locks）を利用できないため、書き込みを実行できません。";
  }
  if (isStorageUnreadable(snapshot.storageStatus)) {
    return "保存領域を読み取れないため、書き込みを実行できません。保存領域を復旧してから再試行してください。";
  }
  if (snapshot.readOnly) {
    return "このタブは読み取り専用のため、書き込みを実行できません。";
  }
  return null;
}

/**
 * 行の状態だけで取り消し可能かどうか（I-1）。
 */
export function isEntryCancelable(entry: OutboxEntry): boolean {
  return isUntriedQueued(entry) || entry.state === "failed_permanent";
}

/**
 * 画面全体の書込可否を含めて行を取り消し可能かどうか（I-1）。
 */
export function canCancelOutboxEntry(entry: OutboxEntry, canMutate: boolean): boolean {
  return canMutate && isEntryCancelable(entry);
}

/**
 * 行の状態だけで修正して再送（409 別送信含む）可能かどうか（I-1）。
 */
export function isEntryReplaceable(entry: OutboxEntry): boolean {
  return entry.state === "failed_permanent" && entry.last_error_class !== "http_403";
}

/**
 * 画面全体の書込可否を含めて行を修正して再送可能かどうか（I-1）。
 */
export function canReplaceOutboxEntry(entry: OutboxEntry, canMutate: boolean): boolean {
  return canMutate && isEntryReplaceable(entry);
}

/**
 * 退避した編集下書きが現在の行と同一の編集対象であるか判定する（I-7）。
 */
export function isEditDraftMatchingEntry(draft: OutboxEditDraft, entry: OutboxEntry): boolean {
  return (
    draft.messageId === entry.message_id &&
    draft.conversationId === entry.conversation_id &&
    draft.enqueueSeq === entry.enqueue_seq &&
    draft.originalContent === entry.request.content_md &&
    sameRecipientIds(draft.originalRecipientIds, entryRecipientIds(entry)) &&
    isEntryReplaceable(entry)
  );
}

/**
 * 429 送信制限以外に併存している停止要因の解除条件を列挙する（I-6・判断変更5）。
 */
export function getNonRateLimitPauseReasons(
  snapshot: OutboxSnapshot,
  globalPause: OutboxGlobalPauseState,
): readonly string[] {
  const reasons: string[] = [];
  if (globalPause.isAuthPaused) {
    reasons.push("再ログイン");
  }
  if (globalPause.isProlongedPaused) {
    reasons.push("長期停止の手動再開");
  }
  if (snapshot.lockStatus === "unavailable") {
    reasons.push("Web Locks 利用可能環境での再開");
  }
  if (snapshot.storageStatus === "version_outdated") {
    reasons.push("ページの再読み込み");
  }
  if (
    (snapshot.storageStatus !== "ready" && snapshot.storageStatus !== "version_outdated") ||
    snapshot.meta?.storage_evicted === true
  ) {
    reasons.push("保存領域の復旧");
  }
  if (
    snapshot.readOnly &&
    snapshot.lockStatus !== "unavailable" &&
    snapshot.storageStatus === "ready"
  ) {
    reasons.push("読み取り専用状態の解消");
  }
  return reasons;
}

/**
 * 先頭行停止時に「他の会話の送信は継続されます」と明言できるか（判断変更5・I-6）。
 */
export function canOtherConversationsContinue(
  snapshot: OutboxSnapshot,
  globalPause: OutboxGlobalPauseState,
): boolean {
  if (!snapshot.isLeader) return false;
  if (snapshot.lockStatus !== "available") return false;
  if (snapshot.readOnly) return false;
  if (snapshot.storageStatus !== "ready") return false;
  if (snapshot.meta === null || snapshot.meta.storage_evicted === true) return false;
  if (globalPause.hasAnyGlobalPause) return false;
  return true;
}

/**
 * 全体停止状態（認証停止・429・長期停止）をスナップショットと現在時刻から判定する。
 */
export function getGlobalPauseState(
  snapshot: OutboxSnapshot,
  nowMs: number,
): OutboxGlobalPauseState {
  const isAuthPaused = snapshot.meta?.auth_paused === true;
  const rawRateLimitUntil = snapshot.meta?.rate_limit_until ?? null;
  const isRateLimited = rawRateLimitUntil !== null && rawRateLimitUntil > nowMs;
  const isProlongedPaused = snapshot.meta?.prolonged_failure_paused === true;
  return {
    isAuthPaused,
    isRateLimited,
    rateLimitUntil: isRateLimited ? rawRateLimitUntil : null,
    isProlongedPaused,
    hasAnyGlobalPause: isAuthPaused || isRateLimited || isProlongedPaused,
  };
}

/**
 * 未試行 queued かどうか（attempt_count === 0 かつ acceptance_unknown === false）。
 */
export function isUntriedQueued(entry: OutboxEntry): boolean {
  return entry.state === "queued" && entry.attempt_count === 0 && !entry.acceptance_unknown;
}

/**
 * 一時失敗によるバックオフ待機中（または再試行待ち）の queued かどうか。
 */
export function isRetryWaitingQueued(entry: OutboxEntry): boolean {
  return entry.state === "queued" && !isUntriedQueued(entry);
}

/**
 * ヘッダ要約の内訳を算出する（判断6）。
 */
export function computePendingSummary(entries: readonly OutboxEntry[]): PendingSummaryBreakdown {
  let failedPermanent = 0;
  let retryWaiting = 0;
  let pausedAuth = 0;
  let sending = 0;
  let untried = 0;

  for (const entry of entries) {
    if (!isPendingOutboxState(entry.state)) continue;
    switch (entry.state) {
      case "failed_permanent":
        failedPermanent += 1;
        break;
      case "paused_auth":
        pausedAuth += 1;
        break;
      case "sending":
        sending += 1;
        break;
      case "queued":
        if (isUntriedQueued(entry)) {
          untried += 1;
        } else {
          retryWaiting += 1;
        }
        break;
    }
  }

  return {
    total: failedPermanent + retryWaiting + pausedAuth + sending + untried,
    failedPermanent,
    retryWaiting,
    pausedAuth,
    sending,
    untried,
  };
}

/**
 * ヘッダ要約文字列を整形する（判断6）。
 * 例: `未達 3件（要対応 1件・再試行待ち 2件）` / `未達 0件`
 */
export function formatPendingSummaryText(summary: PendingSummaryBreakdown): string {
  if (summary.total === 0) {
    return "未達 0件";
  }

  const parts: string[] = [];
  if (summary.failedPermanent > 0) parts.push(`要対応 ${summary.failedPermanent}件`);
  if (summary.retryWaiting > 0) parts.push(`再試行待ち ${summary.retryWaiting}件`);
  if (summary.pausedAuth > 0) parts.push(`再ログイン待ち ${summary.pausedAuth}件`);
  if (summary.sending > 0) parts.push(`送信中 ${summary.sending}件`);
  if (summary.untried > 0) parts.push(`未試行 ${summary.untried}件`);

  return `未達 ${summary.total}件（${parts.join("・")}）`;
}

/**
 * 保証範囲文言を返す（判断6・判断変更5・仕上げ §1）。
 * 未達 0 件のときは null。
 */
export function getGuaranteeNoticeText(
  pendingTotal: number,
  globalPause: OutboxGlobalPauseState,
  snapshot?: OutboxSnapshot,
): string | null {
  if (pendingTotal <= 0) {
    return null;
  }

  if (
    snapshot &&
    (snapshot.lockStatus === "unavailable" ||
      snapshot.storageStatus === "version_outdated" ||
      snapshot.readOnly ||
      snapshot.storageStatus !== "ready" ||
      snapshot.meta === null ||
      snapshot.meta.storage_evicted === true)
  ) {
    return "送信箱に保存済み。現在のタブ・保存状態が復旧するまで自動再開されません";
  }

  if (globalPause.isProlongedPaused) {
    const extras: string[] = [];
    if (globalPause.isAuthPaused) extras.push("再ログイン");
    if (globalPause.isRateLimited) extras.push("送信制限の解除");
    if (extras.length > 0) {
      return `送信箱に保存済み。自動再送は一時停止中です（再開は手動操作および${extras.join("・")}が必要）`;
    }
    return "送信箱に保存済み。自動再送は一時停止中です（再開は手動操作）";
  }

  if (globalPause.isAuthPaused && globalPause.isRateLimited) {
    return "送信箱に保存済み。再ログインと送信制限の解除の両方が完了するまで送信は停止しています";
  }

  if (globalPause.isAuthPaused) {
    return "送信箱に保存済み。再ログイン後に投入順で自動再開します";
  }

  if (globalPause.isRateLimited) {
    return "送信箱に保存済み。送信制限の解除後に自動再開します";
  }

  return "送信箱に保存済み。アプリを開いたときに再開";
}

/**
 * 未達エントリを会話別にグループ化し、仕様順でソートする（判断3・仕上げ §1）。
 * - 同一会話内：enqueue_seq 昇順
 * - グループ順：(1) failed_permanent を含む会話、(2) その他（先頭行の enqueue_seq 昇順）
 */
export function groupPendingEntries(
  entries: readonly OutboxEntry[],
): readonly OutboxConversationGroup[] {
  const byConversation = new Map<string, OutboxEntry[]>();

  for (const entry of entries) {
    if (!isPendingOutboxState(entry.state)) continue;
    let list = byConversation.get(entry.conversation_id);
    if (!list) {
      list = [];
      byConversation.set(entry.conversation_id, list);
    }
    list.push(entry);
  }

  const groups: OutboxConversationGroup[] = [];
  for (const [conversationId, list] of byConversation) {
    list.sort((a, b) => a.enqueue_seq - b.enqueue_seq);
    const head = list[0];
    if (!head) continue;
    const hasFailedPermanent = list.some((item) => item.state === "failed_permanent");
    const headFailedPermanent = head.state === "failed_permanent";
    const headBackoffWaiting = isRetryWaitingQueued(head);
    groups.push({
      conversationId,
      entries: list,
      hasFailedPermanent,
      headFailedPermanent,
      headBackoffWaiting,
      headEnqueueSeq: head.enqueue_seq,
    });
  }

  groups.sort((a, b) => {
    if (a.hasFailedPermanent !== b.hasFailedPermanent) {
      return a.hasFailedPermanent ? -1 : 1;
    }
    return a.headEnqueueSeq - b.headEnqueueSeq || a.conversationId.localeCompare(b.conversationId);
  });

  return groups;
}

/**
 * acked 行を enqueue_seq 昇順で抽出する（判断10）。
 */
export function getAckedEntries(entries: readonly OutboxEntry[]): readonly OutboxEntry[] {
  return entries
    .filter((entry) => entry.state === "acked")
    .sort((a, b) => a.enqueue_seq - b.enqueue_seq);
}

/**
 * 会話 ID から表示名とリンク先を解決する（判断3）。
 */
export function resolveConversationInfo(
  conversationId: string,
  conversationsById: ReadonlyMap<string, OutboxConversationSummary>,
  projectsById: ReadonlyMap<string, ProjectSummary>,
  visited: Set<string> = new Set(),
): ResolvedConversationInfo {
  const fallbackLabel = `会話 ${conversationId.slice(0, 8)}`;
  if (visited.has(conversationId)) {
    return { label: fallbackLabel, target: null };
  }
  visited.add(conversationId);

  const conv = conversationsById.get(conversationId);
  if (!conv) {
    return { label: fallbackLabel, target: null };
  }

  if (conv.scope_type === "main") {
    return {
      label: "メイン会話",
      target: { to: "/" },
    };
  }

  if (conv.scope_type === "project_stream") {
    const projectName = conv.project_id
      ? (projectsById.get(conv.project_id)?.name ?? `プロジェクト ${conv.project_id.slice(0, 8)}`)
      : fallbackLabel;
    const trimmedTitle = conv.title?.trim() ?? "";
    const label = trimmedTitle.length > 0 ? `${projectName}／${trimmedTitle}` : projectName;
    const target: ConversationRouteTarget | null = conv.project_id
      ? { to: "/projects/$projectId", params: { projectId: conv.project_id } }
      : null;
    return { label, target };
  }

  // thread
  const parentInfo = conv.parent_conversation_id
    ? resolveConversationInfo(conv.parent_conversation_id, conversationsById, projectsById, visited)
    : null;
  const threadTitle = conv.title?.trim() ? conv.title.trim() : "スレッド";
  const label = parentInfo ? `${parentInfo.label}／${threadTitle}` : threadTitle;
  const target: ConversationRouteTarget | null =
    parentInfo?.target ??
    (conv.project_id
      ? { to: "/projects/$projectId", params: { projectId: conv.project_id } }
      : null);

  return { label, target };
}

/**
 * メンバー ID から現在名とアーカイブ状態を解決する（判断4）。
 */
export function resolveMemberInfo(
  memberId: string,
  membersById: ReadonlyMap<string, OutboxMemberSummary>,
): ResolvedMemberInfo {
  const member = membersById.get(memberId);
  if (!member) {
    return {
      label: memberId.slice(0, 8),
      isArchived: false,
      found: false,
    };
  }
  return {
    label: member.name,
    isArchived: member.is_archived,
    found: true,
  };
}

export type EntryStateTone = "default" | "working" | "awaiting" | "failed";

export interface EntryStatusDisplay {
  readonly label: string;
  readonly tone: EntryStateTone;
  readonly reason: string | null;
  readonly nextAttemptAt: number | null;
}

/**
 * 行の状態文言・理由・次回試行時刻を B3 §3・仕上げ §1 に従って算出する。
 */
export function getEntryStatusDisplay(
  entry: OutboxEntry,
  globalPause: OutboxGlobalPauseState,
): EntryStatusDisplay {
  if (entry.state === "sending") {
    return {
      label: "送信中／未確認",
      tone: "working",
      reason: null,
      nextAttemptAt: null,
    };
  }

  if (entry.state === "paused_auth") {
    return {
      label: "未確認・再ログインが必要",
      tone: "awaiting",
      reason: "セッションの有効期限が切れました",
      nextAttemptAt: null,
    };
  }

  if (entry.state === "failed_permanent") {
    return {
      label: "未確認・要対応",
      tone: "failed",
      reason: formatErrorReason(entry),
      nextAttemptAt: null,
    };
  }

  if (entry.state === "acked") {
    return {
      label: entry.reconcile_failed ? "同期異常" : "サーバー受付済み（同期中）",
      tone: entry.reconcile_failed ? "failed" : "default",
      reason: entry.reconcile_failed
        ? "サーバーで受付済みですが、確定一覧との照合が完了していません"
        : null,
      nextAttemptAt: null,
    };
  }

  // queued
  const reasonForEntry =
    entry.last_error_class === "http_429" && !globalPause.isRateLimited
      ? "前回の送信制限"
      : formatErrorReason(entry);

  if (globalPause.isProlongedPaused && !isUntriedQueued(entry)) {
    return {
      label: "未確認・自動再送を一時停止中",
      tone: "failed",
      reason: reasonForEntry,
      nextAttemptAt: null,
    };
  }

  if (
    globalPause.isRateLimited &&
    (!isUntriedQueued(entry) || entry.last_error_class === "http_429")
  ) {
    const nextAttempt = computeEffectiveNextAttemptAt(
      entry.next_attempt_at,
      globalPause.rateLimitUntil,
    );
    return {
      label: "未確認・送信制限待ち",
      tone: "awaiting",
      reason: reasonForEntry ?? "送信制限により一時停止中",
      nextAttemptAt: nextAttempt,
    };
  }

  if (isRetryWaitingQueued(entry) || entry.last_error_class === "http_429") {
    const nextAttempt = computeEffectiveNextAttemptAt(
      entry.next_attempt_at,
      globalPause.rateLimitUntil,
    );
    return {
      label: "未確認・再試行待ち",
      tone: "awaiting",
      reason: reasonForEntry,
      nextAttemptAt: nextAttempt,
    };
  }

  return {
    label: "未確認（送信箱保持）",
    tone: "default",
    reason: null,
    nextAttemptAt: null,
  };
}

/**
 * 行メタ情報の試行回数表示を返す（N-1）。
 * attempt_count === 0 でも acceptance_unknown === true の場合は「未試行」と断定しない。
 */
export function formatAttemptCountText(entry: OutboxEntry): string {
  if (entry.attempt_count > 0) {
    return `試行 ${entry.attempt_count}回`;
  }
  if (entry.acceptance_unknown) {
    return "試行回数未記録";
  }
  return "未試行";
}

function computeEffectiveNextAttemptAt(
  entryNextAttemptAt: number | null,
  rateLimitUntil: number | null,
): number | null {
  if (entryNextAttemptAt !== null && rateLimitUntil !== null) {
    return Math.max(entryNextAttemptAt, rateLimitUntil);
  }
  return entryNextAttemptAt ?? rateLimitUntil;
}

/**
 * エラー分類・理由コード・公開メッセージ を日本語の理由文言へ変換する。
 */
export function formatErrorReason(entry: OutboxEntry): string | null {
  const errorClass = entry.last_error_class;
  const publicMessage = entry.last_error_message?.trim() || null;

  switch (errorClass) {
    case "network":
      return "通信エラー";
    case "timeout":
      return "タイムアウト";
    case "http_5xx":
      return "サーバーの一時障害";
    case "invalid_ack":
    case "leader_takeover":
      return "前回の送信結果を確認中";
    case "http_429":
      return "送信制限により一時停止中";
    case "http_401":
      return "セッションの有効期限が切れました";
    case "http_403":
      return `送信が拒否されました（${publicMessage ?? "認可または検証エラー"}）`;
    case "http_409": {
      if (isFingerprintConflict(entry)) {
        return "同じメッセージ ID で別の内容がすでにサーバーで受付済みです";
      }
      switch (entry.last_error_code) {
        case "member_not_nominatable":
          return "宛先のメンバーは現在利用できないため、送信できません";
        case "conversation_archived":
          return "この会話はアーカイブ済みのため、送信できません";
        case "project_archived":
          return "このプロジェクトはアーカイブ済みのため、送信できません";
        case "settings_require_adjustment":
          return "送信するには宛先の設定を調整する必要があります";
        case "acceptance_conditions_changed":
          return "受付条件が変わったため、送信を受け付けられませんでした";
        default:
          return publicMessage
            ? `送信を受け付けられませんでした（${publicMessage}）`
            : "送信を受け付けられませんでした";
      }
    }
    case "http_400":
    case "http_422":
      return publicMessage ?? "送信内容に問題があるため受け付けられませんでした";
    case "http_4xx_other":
      return publicMessage
        ? `送信要求が拒否されました（${publicMessage}）`
        : "送信要求が拒否されました";
    case null:
      return publicMessage;
  }
}

/**
 * TanStack Router の履歴状態から「元の画面に戻る」が可能か判定する（判断2）。
 */
export function canNavigateBackInApp(): boolean {
  if (typeof window === "undefined") return false;
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null) return false;
  const index = (state as Record<string, unknown>).__TSR_index;
  return typeof index === "number" && Number.isFinite(index) && index >= 1;
}
