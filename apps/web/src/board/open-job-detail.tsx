import { useWindows } from "../windows";
import { frontJob, JobDetail } from "./job-detail";

export function useOpenJobDetail() {
  const manager = useWindows();
  return (id: string, title: string, triggerElement: HTMLElement) => {
    if (frontJob(manager, id)) return;
    manager.open({
      target: { kind: "job", id },
      // ウィンドウ基盤の固定名に、辿ると変わる ID・タイトルを埋め込まない。
      title: "ジョブ詳細",
      triggerElement,
      renderContent: (content) => <JobDetail title={title} content={content} />,
    });
  };
}
