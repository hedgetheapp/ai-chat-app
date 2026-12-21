const isolated =
  import.meta.env.MODE === "ui-v2-preview" && import.meta.env.VITE_UI_V2_PREVIEW === "1";
if (isolated && location.pathname.replace(/\/+$/, "") === "/__ui-v2-preview") {
  void import("./preview-app").catch(() => {
    const root = document.getElementById("root");
    if (root) root.textContent = "隔離プレビューを起動できません。";
  });
} else {
  const root = document.getElementById("root");
  if (root) root.textContent = "隔離入口ではありません。";
}
