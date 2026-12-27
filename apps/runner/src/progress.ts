import type { ProgressEvent } from "./adapter";
import type { Ownership, ProgressReportBody, WorkerApi } from "./worker-api";

/** 進捗送信の最小間隔（契約 §7）。 */
export const PROGRESS_MIN_INTERVAL_MS = 4_000;
/** 1ジョブあたりの中間送信の上限。 */
export const PROGRESS_MAX_INTERMEDIATE_SENDS = 30;

export type PublicStep = { kind: "thought" | "summary"; text: string };

type ProgressSender = Pick<WorkerApi, "reportProgress">;

/**
 * 1ジョブ分の進捗パイプライン。
 * - stepKind 付きイベントは受信順に蓄積し、完了時に public_steps として返す。
 * - ライブ送信は「最初の変化は即時／送信中は最新1件だけ保持／最小間隔 4 秒／
 *   中間は最大30件」で絞る。
 * - 送信失敗は黙って落とす。進捗はジョブ本体（complete 等）を妨げない。
 * - 完了直前は送信を待たない（discard）。complete が自身の変更通知を出し、
 *   遅れて届いた進捗は Worker 側の generation / seq ガードに委ねる。
 */
export class ProgressPipeline {
  private seq = 0;
  private intermediateSent = 0;
  private lastSentAt: number | undefined;
  private inFlight: Promise<void> | undefined;
  private pending: ProgressEvent | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private readonly steps: PublicStep[] = [];

  constructor(
    private readonly sender: ProgressSender,
    private readonly jobId: string,
    private readonly ownership: Ownership,
    private readonly options: {
      minIntervalMs?: number;
      maxIntermediateSends?: number;
      now?: () => number;
    } = {},
  ) {}

  private get minIntervalMs(): number {
    return this.options.minIntervalMs ?? PROGRESS_MIN_INTERVAL_MS;
  }

  private get maxIntermediateSends(): number {
    return this.options.maxIntermediateSends ?? PROGRESS_MAX_INTERMEDIATE_SENDS;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  push(event: ProgressEvent): void {
    if (event.stepKind !== undefined && typeof event.text === "string") {
      this.steps.push({ kind: event.stepKind, text: event.text });
    }
    if (this.closed) return;
    this.pending = event;
    this.pump();
  }

  accumulatedSteps(): readonly PublicStep[] {
    return this.steps;
  }

  /**
   * 送信の打ち切り。失敗・取消時は蓄積も呼び出し側が使わずに捨てる。
   * 完了時は complete を待たせないため、保持中の最新1件だけを送らずに捨てる
   * （蓄積済みの steps は complete に同梱するため消さない）。
   */
  discard(): void {
    this.closed = true;
    this.pending = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private pump(): void {
    if (this.closed || this.inFlight || !this.pending || this.timer) return;
    if (this.intermediateSent >= this.maxIntermediateSends) return;
    const elapsed =
      this.lastSentAt === undefined ? Number.POSITIVE_INFINITY : this.now() - this.lastSentAt;
    const wait = this.minIntervalMs - elapsed;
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

  private send(event: ProgressEvent): Promise<void> {
    this.seq += 1;
    this.intermediateSent += 1;
    this.lastSentAt = this.now();
    const body: ProgressReportBody = {
      seq: this.seq,
      kind: event.kind,
      ...(event.phase !== undefined ? { phase: event.phase } : {}),
      ...(event.text !== undefined ? { text: event.text } : {}),
    };
    const sending = (async () => {
      try {
        await this.sender.reportProgress(this.jobId, this.ownership, body);
      } catch {
        // 進捗送信の失敗は黙って落とす（ジョブ本体へ影響させない）。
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
