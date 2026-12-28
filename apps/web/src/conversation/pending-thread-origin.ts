import type { ConversationDisplayRow } from "../lib/outbox";
import { isPublicThreadRoot } from "./landing";
import type { PendingThreadBinding } from "./pending-thread-local";
import type { ConversationMember } from "./types";

/** Display data only: no IDs for submission, no callbacks, no authorization. */
export type PendingOriginDisplay = Readonly<{
  content: string;
  speaker: string;
  candidateHint: string | null;
}>;

/** A current unique known candidate is a hint, NOT an initial draft assignment. */
export function pendingOriginCandidate(
  id: string | null,
  members: readonly ConversationMember[],
): string | null {
  if (!id) return null;
  const candidates = members.filter((m) => m.id === id);
  const only = candidates[0];
  return candidates.length === 1 && only && !only.is_archived && only.name.trim()
    ? only.name
    : null;
}

function rootAt(rows: readonly ConversationDisplayRow[], b: PendingThreadBinding) {
  const matches = rows.filter((r) => r.message_id === b.rootMessageId);
  if (matches.length !== 1) return null;
  const r = matches[0];
  if (!r || r.kind !== "confirmed") return null;
  if (
    r.display_category !== "normal" ||
    r.has_body !== true ||
    r.message.id !== b.rootMessageId ||
    r.message.conversation_id !== b.parentId ||
    r.message.project_id !== b.projectId ||
    r.message.sender_member_id !== b.rootMemberId ||
    !isPublicThreadRoot(r.message, b.parentId, b.projectId)
  )
    return null;
  return r.message;
}

/** Only use ordinary rendered data that still matches the live confirmed root.
 * Do not fetch an alternative root, use a draft, guess a member, or persist this result. */
export function verifiedPendingOrigin(
  b: PendingThreadBinding,
  shown: readonly ConversationDisplayRow[],
  live: readonly ConversationDisplayRow[],
  members: readonly ConversationMember[],
  candidates: readonly ConversationMember[],
): PendingOriginDisplay | null {
  const root = rootAt(shown, b);
  const latest = rootAt(live, b);
  if (
    !root ||
    !latest ||
    root.sender_type !== latest.sender_type ||
    root.delivery_status !== latest.delivery_status ||
    root.content_md !== latest.content_md ||
    root.created_at !== latest.created_at ||
    root.updated_at !== latest.updated_at ||
    !root.content_md.trim()
  )
    return null;
  if (root.sender_type === "user") {
    return { content: root.content_md, speaker: "清志", candidateHint: null };
  }
  if (root.sender_type !== "ai_member" || !root.sender_member_id) return null;
  const known = members.filter((m) => m.id === root.sender_member_id);
  const onlyKnown = known[0];
  if (known.length !== 1 || !onlyKnown || !onlyKnown.name.trim()) return null;
  return {
    content: root.content_md,
    speaker: onlyKnown.name,
    candidateHint: pendingOriginCandidate(root.sender_member_id, candidates),
  };
}

/** An ID is returned only when both evidence sets passed the display verifier.
 * candidateHint is not used as an ID: the returned identity is the bound root's
 * member ID; user and ambiguous/inactive/absent/nameless candidates have no hint. */
export function verifiedPendingInitialRecipient(
  ...args: Parameters<typeof verifiedPendingOrigin>
): string | null {
  const verified = verifiedPendingOrigin(...args);
  return verified?.candidateHint ? args[0].rootMemberId : null;
}
