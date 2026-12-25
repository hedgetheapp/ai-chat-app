/**
 * AIチャット（仮称）v2.1 途中思考・並列待機・思考ログ開閉 状態設計リファレンス
 *
 * 原則:
 * 1. 確定エリア（messages[]）と待機エリア（pendingAgents[]）を内部データで分離する。
 *    UI上は区切り点線を入れず、通常のチャットと同じ間隔で連続表示する。
 * 2. 複数エージェントが並列稼働し順番が入れ替わっても、回答が完了したエージェントから
 *    pendingAgents[] → messages[] の末尾へ昇格させることで、時刻順と読み順を守る。
 * 3. 長時間ジョブ（セッションID・ステップN/M・経過時間付き）は §1.5 の実行中AIバー、
 *    通常の短〜中時間チャット応答は3点インジケータ＋1行途中思考で表示する。
 */

export type MemberColorKey = 'blue' | 'green' | 'purple' | 'amber' | 'rose';

export interface MemberTheme {
  id: string;
  name: string;
  initial: string;
  roleLabel?: string; // 例: "総合窓口" / "Mid" / "High"
  colorKey: MemberColorKey;
  cssColorVar: string;     // 例: "var(--color-member-blue)"
  cssColorSoftVar: string; // 例: "var(--color-member-blue-soft)"
}

/** 確定済みメッセージ（上に時系列順で積まれる） */
export interface ConfirmedMessage {
  id: string;
  senderType: 'self' | 'agent';
  memberId?: string;
  /** 完了確定時に付与（待機中は表示しない） */
  timestamp: string; // "HH:MM"
  body: string;
  /** 思考ログ（存在する場合のみヘッダーに「思考 ›」バッジを表示） */
  thoughtSteps?: string[];
  /** 長時間ジョブの非同期完了報告カード用（v2.1 §1.5） */
  asyncReport?: {
    originTime: string;
    title: string;
    elapsedLabel: string;
    savedNoteHint?: string;
    diffTargetId?: string;
  };
}

/** 稼働中の待機エージェント（確定メッセージ直下に点線なしで並べる） */
export interface PendingAgent {
  jobId: string;
  memberId: string;
  /** "short" = 通常チャット返答待ち（3点＋途中思考） / "long_job" = §1.5 緑の実行中AIバー */
  displayMode: 'short' | 'long_job';
  /** 例: "確認中..." / "作成中..." / "整理中..." */
  statusLabel: string;
  /** 1行（スマホ最大2行）のライブ途中思考（任意・非対応アダプタでは省略） */
  liveSummary?: string;
  /** long_job 用の追加情報 */
  sessionShortId?: string; // 例: "#88f2"
  elapsedLabel?: string;   // 例: "04:12"
  stepProgress?: { current: number; total: number };
}

export interface ChatTimelineState {
  messages: ConfirmedMessage[];
  pendingAgents: PendingAgent[];
  /** 思考パネルを展開中の message.id 集合（既定は空＝全閉） */
  expandedThoughtMessageIds: Set<string>;
  /** ユーザーが最下部以外を閲覧中に完了報告が届いた場合の未読ジャンプ対象（v2.1 §1.5） */
  unreadCompletionJump?: {
    messageId: string;
    label: string; // 例: "↓ カーボンの完了報告を見る"
  };
}

/**
 * エージェント完了時の状態遷移（順番入れ替わり対応）
 */
export function onAgentCompleted(
  state: ChatTimelineState,
  jobId: string,
  confirmed: ConfirmedMessage,
  isUserAtBottom: boolean,
  memberName: string
): ChatTimelineState {
  const nextPending = state.pendingAgents.filter((p) => p.jobId !== jobId);
  const nextMessages = [...state.messages, confirmed];

  return {
    ...state,
    messages: nextMessages,
    pendingAgents: nextPending,
    // 最下部以外を閲覧中なら強制スクロールせず、未読ジャンプピルを表示（v2.1 §1.5）
    unreadCompletionJump: isUserAtBottom
      ? undefined
      : {
          messageId: confirmed.id,
          label: `↓ ${memberName}の完了報告を見る`,
        },
  };
}

/**
 * 思考パネルの開閉トグル
 */
export function toggleThoughtDrawer(
  state: ChatTimelineState,
  messageId: string
): ChatTimelineState {
  const next = new Set(state.expandedThoughtMessageIds);
  if (next.has(messageId)) next.delete(messageId);
  else next.add(messageId);
  return { ...state, expandedThoughtMessageIds: next };
}
