import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig(async ({ mode }) => {
  const normal = {
    plugins: [react(), tailwindcss()],
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test/setup.ts"],
      exclude: ["node_modules/**", "dist/**", "e2e/**", "**/*.test.mjs"],
    },
  };
  if (mode !== "ui-v2-preview" || process.env.VITE_UI_V2_PREVIEW !== "1") return normal;
  const { previewPlugin } = await import("./preview/vite-preview");
  // Deliberately ONLY a local, operator-owned auth adapter; never relay ordinary API traffic.
  const raw = process.env.UI_V2_STAGING_AUTHORITY_PORT;
  if (
    raw &&
    (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 65535 || raw === "5187" || raw === "4187")
  )
    throw new Error("Invalid dedicated staging authority port");
  const proxy = raw
    ? {
        "^/__ui-v2-authority/(current|events)$": {
          target: "http://127.0.0.1:" + raw,
          changeOrigin: false,
          followRedirects: false,
        },
      }
    : undefined;
  return {
    ...normal,
    plugins: [...normal.plugins, previewPlugin(!!raw)],
    server: { host: "127.0.0.1", port: 5187, strictPort: true, ...(proxy ? { proxy } : {}) },
    preview: { host: "127.0.0.1", port: 4187, strictPort: true, ...(proxy ? { proxy } : {}) },
    build: {
      outDir: "dist-ui-v2-preview",
      rollupOptions: { input: { main: "index.html", preview: "ui-v2-preview.html" } },
    },
  };
});
