import "../../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createAppRouter } from "../../router";
import { makeHost } from "./host";

const node = document.getElementById("root");
if (!node) throw new Error("Missing root");
if (
  import.meta.env.MODE !== "ui-v2-preview" ||
  import.meta.env.VITE_UI_V2_PREVIEW !== "1" ||
  location.pathname.replace(/\/+$/, "") !== "/__ui-v2-preview"
) {
  node.textContent = "隔離入口ではありません。";
} else {
  const host = makeHost();
  const root = createRoot(node);
  const router = createAppRouter({ uiV2Preview: host });
  root.render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  window.addEventListener(
    "pagehide",
    () => {
      root.unmount();
      host.dispose();
    },
    { once: true },
  );
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) location.reload();
  });
}
