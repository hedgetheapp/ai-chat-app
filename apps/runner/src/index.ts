import { MessageChannel } from "node:worker_threads";
import { loadConfig } from "./config";
import { createDefaultAdapters, startRunner } from "./runner";

async function main(): Promise<void> {
  const config = loadConfig();
  const handle = startRunner(config, {
    adapters: createDefaultAdapters(config),
  });

  // WS の再接続待ちを含め、停止処理が終わるまで CLI を維持する。
  const { port1, port2 } = new MessageChannel();
  port1.ref();

  const onSignal = () => {
    handle.stop();
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await handle.waitUntilStopped();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    port1.close();
    port2.close();
  }
}

void main().catch((error: unknown) => {
  console.error("Runner failed", error);
  process.exitCode = 1;
});
