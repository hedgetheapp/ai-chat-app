import { APP_NAME } from "@ai-chat-app/shared";

export interface RunnerHandle {
  readonly service: string;
  readonly startedAt: string;
  stop: () => void;
  waitUntilStopped: () => Promise<void>;
}

/**
 * 起動して停止指示まで待機する最小 Runner 骨格。
 * 実接続・WS・claim ループ・枠制御は T-10 以降で実装する。
 */
export function startRunner(): RunnerHandle {
  const startedAt = new Date().toISOString();
  let resolveStop: (() => void) | undefined;
  let stopped = false;

  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });

  const keepAliveTimer = setInterval(() => {
    // 待機中のイベントループ維持用（T-10 で補完ポーリングへ置換）
  }, 60_000);

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(keepAliveTimer);
    resolveStop?.();
  };

  return {
    service: `${APP_NAME}-runner`,
    startedAt,
    stop,
    waitUntilStopped: () => stopPromise,
  };
}
