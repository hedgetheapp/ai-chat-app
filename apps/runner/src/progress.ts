import type { ProgressEvent } from "./adapter";
import type { Ownership, ProgressReportBody, WorkerApi } from "./worker-api";

/** 進捗送信の最小間隔（契約 §7）。 */
export const PROGRESS_MIN_INTERVAL_MS = 4_000;
/** 1ジョブあたりの中間送信の上限。末尾 flush 用に常に 1 枠を残す。 */
export const PROGRESS_MAX_INTERMEDIATE_SENDS = 30;
/** 直通し有効時の trailing 再送間隔（設計 §6.2 項目3）。 */
export const PROGRESS_RESEND_INTERVAL_MS = 5_000;
/** 完了前の最終 flush が complete を待たせる上限。 */
const FLUSH_WAIT_MS = 1_000;

export type PublicStep = { kind: "thought" | "summary"; text: string };

type ProgressSender = Pick<WorkerApi, "reportProgress">;
type ProgressReply = Awaited<ReturnType<ProgressSender["reportProgress"]>>;

function settleWithin(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    timer.unref();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    void promise.then(done, done);
  });
}

/**
 * 1ジョブ分の進捗パイプライン。
 * - stepKind 付きイベントは受信順に蓄積し、完了時に public_steps として返す。
 * - ライブ送信は「最初の変化は即時／送信中は最新1件だけ保持／最小間隔 4 秒／
 *   中間は最大30件＋末尾 flush 用に 1 枠温存」で絞る。
 * - 直通し有効時（claim 由来の minIntervalMs あり＋ liveProgress: true）は、
 *   上限到達後も送信を止めず最小間隔を 4 秒へ劣化させ、保存確認が成立しない場合は
 *   最新イベントを同一 seq・resend: true で 5 秒間隔再送する。
 * - 送信失敗は黙って落とす。進捗はジョブ本体（complete 等）を妨げない。
 */
export class ProgressPipeline {
  private seq = 0;
  private intermediateSent = 0;
  private lastSentAt: number | undefined;
  private lastSent: { seq: number; event: ProgressEvent } | undefined;
  private lastSentConfirmed = false;
  private inFlight: Promise<void> | undefined;
  private pending: ProgressEvent | undefined;
  private timer: NodeJS.Timeout | undefined;
  private resendTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private readonly steps: PublicStep[] = [];

  constructor(
    private readonly sender: ProgressSender,
    private readonly jobId: string,
    private readonly ownership: Ownership,
    private readonly options: {
      minIntervalMs?: number;
      maxIntermediateSends?: number;
      liveProgress?: boolean;
      now?: () => number;
    } = {},
  ) {}

  private get isLiveProgress(): boolean {
    return this.options.liveProgress === true && this.options.minIntervalMs !== undefined;
  }

  private get minIntervalMs(): number {
    return this.options.minIntervalMs ?? PROGRESS_MIN_INTERVAL_MS;
  }

  private get maxIntermediateSends(): number {
    return this.options.maxIntermediateSends ?? PROGRESS_MAX_INTERMEDIATE_SENDS;
  }

  private effectiveMinIntervalMs(): number {
    if (this.isLiveProgress && this.intermediateSent >= this.maxIntermediateSends) {
      return Math.max(this.minIntervalMs, PROGRESS_MIN_INTERVAL_MS);
    }
    return this.minIntervalMs;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private clearResendTimer(): void {
    if (this.resendTimer) {
      clearTimeout(this.resendTimer);
      this.resendTimer = undefined;
    }
  }

  push(event: ProgressEvent): void {
    if (event.stepKind !== undefined && typeof event.text === "string") {
      this.steps.push({ kind: event.stepKind, text: event.text });
    }
    if (this.closed) return;
    this.pending = event;
    this.clearResendTimer();
    this.pump();
  }

  accumulatedSteps(): readonly PublicStep[] {
    return this.steps;
  }

  /** 失敗・取消時：蓄積は呼び出し側が使わずに捨て、送信も止める。 */
  discard(): void {
    this.closed = true;
    this.pending = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.clearResendTimer();
  }

  /** 完了直前：保持中の最新1件を短いタイムアウトで送り切る。complete は待たせない。 */
  async flush(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.clearResendTimer();
    if (this.inFlight) await settleWithin(this.inFlight, FLUSH_WAIT_MS);
    if (this.pending) {
      const event = this.pending;
      this.pending = undefined;
      await settleWithin(this.send(event), FLUSH_WAIT_MS);
    }
  }

  private pump(): void {
    if (this.closed || this.inFlight || !this.pending || this.timer) return;
    if (!this.isLiveProgress && this.intermediateSent >= this.maxIntermediateSends) return;
    const elapsed =
      this.lastSentAt === undefined ? Number.POSITIVE_INFINITY : this.now() - this.lastSentAt;
    const wait = this.effectiveMinIntervalMs() - elapsed;
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, wait);
      this.timer.unref();
      return;
    }
    const event = this.pending;
    this.pending = undefined;
    void this.send(event);
  }

  private isConfirmed(reply: ProgressReply, targetSeq: number): boolean {
    return (
      reply.snapshotGeneration !== null &&
      reply.snapshotSeq !== null &&
      Number.isSafeInteger(reply.snapshotGeneration) &&
      Number.isSafeInteger(reply.snapshotSeq) &&
      reply.snapshotGeneration === this.ownership.generation &&
      reply.snapshotSeq >= targetSeq
    );
  }

  private handleProgressReply(seq: number, sentAt: number, reply: ProgressReply): void {
    if (this.closed || this.pending || this.lastSent?.seq !== seq) return;
    if (this.isConfirmed(reply, seq)) {
      this.lastSentConfirmed = true;
      this.clearResendTimer();
      return;
    }
    const wait = Math.max(0, PROGRESS_RESEND_INTERVAL_MS - (this.now() - sentAt));
    this.clearResendTimer();
    this.resendTimer = setTimeout(() => {
      this.resendTimer = undefined;
      this.resendLast();
    }, wait);
    this.resendTimer.unref();
  }

  private resendLast(): void {
    if (
      this.closed ||
      !this.isLiveProgress ||
      this.pending ||
      this.inFlight ||
      !this.lastSent ||
      this.lastSentConfirmed
    ) {
      return;
    }
    const { seq, event } = this.lastSent;
    void this.send(event, { resendSeq: seq });
  }

  private send(event: ProgressEvent, options?: { resendSeq?: number }): Promise<void> {
    const resendSeq = options?.resendSeq;
    const isResend = resendSeq !== undefined;
    const seq = isResend ? resendSeq : ++this.seq;
    const sentAt = this.now();
    if (!isResend) {
      this.intermediateSent += 1;
      this.lastSentAt = sentAt;
      this.lastSent = { seq, event };
      this.lastSentConfirmed = false;
    }
    this.clearResendTimer();
    const body: ProgressReportBody = {
      seq,
      kind: event.kind,
      ...(event.phase !== undefined ? { phase: event.phase } : {}),
      ...(event.text !== undefined ? { text: event.text } : {}),
      ...(isResend ? { resend: true } : {}),
    };
    const sending = (async () => {
      let reply: ProgressReply | undefined;
      try {
        reply = await this.sender.reportProgress(this.jobId, this.ownership, body);
      } catch {
        // 進捗送信の失敗は黙って落とす（ジョブ本体へ影響させない）。
      }
      if (reply !== undefined && this.isLiveProgress) {
        this.handleProgressReply(seq, sentAt, reply);
      }
    })();
    this.inFlight = sending;
    void sending.then(() => {
      if (this.inFlight === sending) this.inFlight = undefined;
      this.pump();
    });
    return sending;
  }
}
