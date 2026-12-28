import { useWindows } from "../windows";
import { JobDetail } from "./job-detail";

export function useOpenJobDetail() {
  const manager = useWindows();
  return (id: string, title: string, triggerElement: HTMLElement) => {
    manager.open({
      target: { kind: "job", id },
      presentation: "single-job-detail",
      initialForm: "drawer",
      title: "ジョブ詳細",
      triggerElement,
      renderContent: (content) => <JobDetail title={title} content={content} />,
    });
  };
}
