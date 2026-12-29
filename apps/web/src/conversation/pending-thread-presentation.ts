/** An unobserved first authentication snapshot is not authorization, but
 * also is not evidence that a previously granted activation was revoked.
 * Once a generation was granted, losing it is terminal for this activation.
 */
export type PendingOriginGrant =
  | { readonly kind: "awaiting" }
  | { readonly kind: "granted"; readonly generation: number }
  | { readonly kind: "revoked" };

export function observePendingOriginGrant(
  previous: PendingOriginGrant,
  generation: number | null,
  stopped: boolean,
): PendingOriginGrant {
  if (previous.kind === "revoked") return previous;
  if (stopped) return { kind: "revoked" };
  if (previous.kind === "granted")
    return generation === previous.generation ? previous : { kind: "revoked" };
  return generation === null ? previous : { kind: "granted", generation };
}

export function connectedPendingHost(
  portal: { readonly parentNode: unknown },
  host: { readonly isConnected: boolean } | null | undefined,
): boolean {
  return !!host?.isConnected && portal.parentNode === host;
}

/** No editable portal subtree is mounted into a not-yet-attached host.
 * A committed editor may remain mounted during a host handoff; its inputs
 * already belong to the store, and presentation/authorization are separate.
 */
export function pendingEditorReady(input: {
  readonly connected: boolean;
  readonly visible: boolean;
  readonly preparing: boolean;
  readonly authorized: boolean;
  readonly originVerified: boolean;
}): boolean {
  return (
    input.connected && input.visible && !input.preparing && input.authorized && input.originVerified
  );
}

/** Only after the store has committed the verified real entrance. A no-target
 * interval is the expected portal handoff; an actual different target is not.
 */
export function matchesConfirmedPendingHandoff(
  binding: {
    readonly parentId: string;
    readonly projectId: string | null;
    readonly rootMessageId: string;
    readonly path: string;
    readonly owner: symbol;
    readonly surface: symbol;
  },
  realId: string,
  target: {
    readonly kind: "origin" | "pending" | "card";
    readonly path: string;
    readonly owner?: symbol;
    readonly surface?: symbol;
    readonly ref: {
      readonly id: string | null;
      readonly parent_id: string;
      readonly project_id: string | null;
      readonly root_id: string;
    };
  } | null,
): boolean {
  if (target === null) return true;
  return (
    target.kind !== "card" &&
    target.surface === binding.surface &&
    (target.kind !== "pending" || target.owner === binding.owner) &&
    target.path === binding.path &&
    target.ref.parent_id === binding.parentId &&
    target.ref.project_id === binding.projectId &&
    target.ref.root_id === binding.rootMessageId &&
    (target.ref.id === null || target.ref.id === realId)
  );
}

/** Public/root/scope checks precede this comparison. Do not reuse a rendered
 * body or recipient proof if the live source changed in the meantime. */
export function samePendingSource(
  shown: {
    readonly sender_type: string;
    readonly delivery_status: string;
    readonly content_md: string;
    readonly created_at: string;
    readonly updated_at: string;
  } | null,
  fresh: {
    readonly sender_type: string;
    readonly delivery_status: string;
    readonly content_md: string;
    readonly created_at: string;
    readonly updated_at: string;
  } | null,
): boolean {
  return (
    shown !== null &&
    fresh !== null &&
    shown.sender_type === fresh.sender_type &&
    shown.delivery_status === fresh.delivery_status &&
    shown.content_md === fresh.content_md &&
    shown.created_at === fresh.created_at &&
    shown.updated_at === fresh.updated_at
  );
}
