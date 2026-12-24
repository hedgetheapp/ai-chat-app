/** Old import kept for the project-scoped S11 entry. Data is now thread-based. */
import { ThreadIndex } from "./thread-index";
import type { SyncJobSnapshot, ThreadReplyListItem } from "./types";
export interface ThreadRepliesViewProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly openGeneration?: number;
  readonly knownJobSnapshotsById?: ReadonlyMap<string, SyncJobSnapshot>;
  readonly knownJobSnapshotsByThread?: ReadonlyMap<string, ReadonlyMap<string, SyncJobSnapshot>>;
  readonly onOpenThreadReply: (
    item: ThreadReplyListItem,
    signal: AbortSignal,
  ) => Promise<boolean | null>;
}
export function ThreadRepliesView({ projectId }: ThreadRepliesViewProps) {
  return <ThreadIndex key={projectId} origin="chat" project={projectId} />;
}
