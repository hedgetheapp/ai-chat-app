import type { WorkerEnv } from "../src/env";
import { app } from "../src/index";

export { RunnerHub } from "../src/runner-hub";

export default {
  fetch(request: Request, env: WorkerEnv, context: ExecutionContext) {
    return app.fetch(request, env, context);
  },
};
