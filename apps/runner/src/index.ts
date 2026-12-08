import { startRunner } from "./runner";

async function main(): Promise<void> {
  const handle = startRunner();

  const onSignal = () => {
    handle.stop();
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  await handle.waitUntilStopped();
}

void main();
