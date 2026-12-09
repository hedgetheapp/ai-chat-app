import { defineConfig } from "vitest/config";

const workersModule = "virtual:node-test-cloudflare-workers";
const resolvedWorkersModule = `\0${workersModule}`;

export default defineConfig({
  resolve: {
    alias: [{ find: /^cloudflare:workers$/, replacement: workersModule }],
  },
  plugins: [
    {
      name: "node-test-cloudflare-workers",
      resolveId(id) {
        if (id === workersModule) return resolvedWorkersModule;
      },
      load(id) {
        if (id === resolvedWorkersModule) {
          // Node 上で Worker のルーターを読み込むための基底クラス。
          // RunnerHub の実行は esbuild で別途バンドルした Miniflare Worker が担う。
          return "export class DurableObject {}";
        }
      },
    },
  ],
});
