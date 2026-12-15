import { useWindows } from "../windows";
import { frontJob, JobDetail } from "./job-detail";

export function useOpenJobDetail() {
  const manager = useWindows();
  return (id: string, title: string, triggerElement: HTMLElement) => {
    if (frontJob(manager, id)) return;
    manager.open({
      target: { kind: "job", id },
      title: `ジョブ詳細（${title || id}）`,
      triggerElement,
      renderContent: (content) => <JobDetail title={title} content={content} />,
    });
  };
}
