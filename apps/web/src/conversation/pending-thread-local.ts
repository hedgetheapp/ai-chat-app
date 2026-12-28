/**
 * Local-only, unconnected candidate for U-26(3).
 *
 * A pending surface has no server thread ID. It is not a ThreadRef, an expanded
 * persisted thread, a conversation store key, an outbox destination, or proof
 * of access. The caller must separately use the existing public-root check,
 * current workspace guard, and normal composer contracts. Nothing here opens
 * a server thread or sends a message.
 */
export type PendingThreadBinding = Readonly<{
  parentId: string;
  projectId: string | null;
  rootMessageId: string;
  rootMemberId: string | null;
  path: string;
  owner: symbol;
  surface: symbol;
  activation: symbol;
}>;

export type PendingThreadDraft = Readonly<{
  content: string;
  recipientMemberIds: readonly string[];
}>;

export type PendingThreadLocal = Readonly<{
  kind: "local_pending_thread";
  binding: PendingThreadBinding;
  draft: PendingThreadDraft;
  baseline: PendingThreadDraft;
}>;

type State = PendingThreadLocal | null;
type Changed = { ok: true; state: State };
type Refused = {
  ok: false;
  state: State;
  reason: "owner_or_generation_changed" | "existing_workspace_denied" | "input_remaining";
};
type Transition = Changed | Refused;

const equal = (a: PendingThreadBinding, b: PendingThreadBinding): boolean =>
  a.parentId === b.parentId &&
  a.projectId === b.projectId &&
  a.rootMessageId === b.rootMessageId &&
  a.rootMemberId === b.rootMemberId &&
  a.path === b.path &&
  a.owner === b.owner &&
  a.surface === b.surface &&
  a.activation === b.activation;

export function localInputRemaining(state: PendingThreadLocal): boolean {
  // Preserve whitespace and selections too. This is only a local editing
  // guard, not a substitute for the existing workspace's own dirty check.
  const current = new Set(state.draft.recipientMemberIds);
  const base = new Set(state.baseline.recipientMemberIds);
  return (
    state.draft.content !== state.baseline.content ||
    current.size !== base.size ||
    [...current].some((id) => !base.has(id))
  );
}

/** Seeding an untouched draft is not a user edit. Never clear an existing choice. */
export function applyInitialRecipient(
  current: State,
  expected: PendingThreadLocal,
  binding: PendingThreadBinding,
  memberId: string,
): Transition {
  if (
    !current ||
    current !== expected ||
    !equal(current.binding, binding) ||
    !memberId ||
    memberId !== binding.rootMemberId
  )
    return { ok: false, state: current, reason: "owner_or_generation_changed" };
  if (localInputRemaining(current) || current.draft.recipientMemberIds.length !== 0)
    return { ok: false, state: current, reason: "input_remaining" };
  return {
    ok: true,
    state: {
      ...current,
      draft: { ...current.draft, recipientMemberIds: [memberId] },
      baseline: { ...current.baseline, recipientMemberIds: [memberId] },
    },
  };
}

/** Caller supplies an already verified displayed-root context. */
export function openLocalPending(
  current: State,
  binding: PendingThreadBinding,
  existingWorkspaceAllowed: boolean,
): Transition {
  if (!existingWorkspaceAllowed)
    return { ok: false, state: current, reason: "existing_workspace_denied" };
  if (current) {
    if (equal(current.binding, binding)) return { ok: true, state: current };
    // Never displace another owner or root by rendering a second surface.
    return { ok: false, state: current, reason: "owner_or_generation_changed" };
  }
  return {
    ok: true,
    state: {
      kind: "local_pending_thread",
      binding: { ...binding },
      draft: { content: "", recipientMemberIds: [] },
      baseline: { content: "", recipientMemberIds: [] },
    },
  };
}

/** The rendered snapshot and its full binding must still be current. */
export function updateLocalPending(
  current: State,
  expected: PendingThreadLocal,
  binding: PendingThreadBinding,
  patch: Partial<PendingThreadDraft>,
): Transition {
  if (!current || current !== expected || !equal(current.binding, binding))
    return { ok: false, state: current, reason: "owner_or_generation_changed" };
  const ids = patch.recipientMemberIds ?? current.draft.recipientMemberIds;
  return {
    ok: true,
    state: {
      ...current,
      draft: {
        content: patch.content ?? current.draft.content,
        recipientMemberIds: [...ids],
      },
    },
  };
}

/**
 * Shared local prerequisite for explicit close and scope-leave. A denied
 * operation returns the original draft, not an empty replacement. No caller
 * may derive permission to send or create a thread from this return value.
 */
export function closeLocalPending(
  current: State,
  expected: PendingThreadLocal,
  binding: PendingThreadBinding,
  existingWorkspaceAllowed: boolean,
): Transition {
  if (!current || current !== expected || !equal(current.binding, binding))
    return { ok: false, state: current, reason: "owner_or_generation_changed" };
  if (!existingWorkspaceAllowed)
    return { ok: false, state: current, reason: "existing_workspace_denied" };
  if (localInputRemaining(current)) return { ok: false, state: current, reason: "input_remaining" };
  return { ok: true, state: null };
}
