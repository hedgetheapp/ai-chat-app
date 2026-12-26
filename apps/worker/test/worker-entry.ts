import type { WorkerEnv } from "../src/env";
import worker, { app } from "../src/index";

export { RunnerHub } from "../src/runner-hub";
export { WebSyncHub } from "../src/web-sync-hub";

export default {
  fetch(request: Request, env: WorkerEnv, context: ExecutionContext) {
    return app.fetch(request, env, context);
  },

  scheduled(event: ScheduledEvent, env: WorkerEnv, context: ExecutionContext) {
    return worker.scheduled(event, env, context);
  },
};
