import { lazy, Suspense } from "react";
import { useWindows } from "../windows";

const LazyDocumentDetail = lazy(async () => ({
  default: (await import("./document-detail-screen")).DocumentDetail,
}));

export function useOpenNote() {
  const wm = useWindows();
  return (id: string, trigger: HTMLElement) =>
    wm.open({
      target: { kind: "note", id },
      title: "ノート詳細",
      triggerElement: trigger,
      renderContent: (c) => (
        <Suspense fallback={<p>読み込み中…</p>}>
          <LazyDocumentDetail key={id} id={id} content={c} />
        </Suspense>
      ),
    });
}
