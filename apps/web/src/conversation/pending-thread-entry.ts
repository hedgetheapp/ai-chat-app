import type { ConfirmedMessage } from "../lib/outbox";
import { isPublicThreadRoot } from "./landing";
import type { PendingThreadBinding } from "./pending-thread-local";
/** The menu action has only a local capability. Creating a server thread is
 * not part of this interface, nor is selecting a known ThreadRef. */
export function openPendingFromMessage(
  root: Pick<
    ConfirmedMessage,
    "id" | "conversation_id" | "project_id" | "sender_type" | "sender_member_id" | "delivery_status"
  >,
  scope: Omit<PendingThreadBinding, "activation" | "rootMemberId">,
  open: (binding: PendingThreadBinding) => boolean,
) {
  return (
    root.id === scope.rootMessageId &&
    isPublicThreadRoot(root, scope.parentId, scope.projectId) &&
    open({
      ...scope,
      rootMemberId: root.sender_member_id,
      activation: Symbol("thread-activation"),
    })
  );
}
