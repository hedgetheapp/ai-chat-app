import type { ComposerController } from "./composer-controller";
import type { PendingThreadSlot } from "./pending-thread-slot";
import type { ComposerDraftState } from "./types";

type Snapshot = NonNullable<ReturnType<PendingThreadSlot["get"]>>;
const inactive: ComposerDraftState = {
  content: "",
  recipientMemberIds: [],
  saveError: null,
};

/** One rendered immutable slot snapshot. Never read a replacement owner's draft
 * through an old controller, or address a conversation using a local UI ID. */
export function localComposerController(
  slot: PendingThreadSlot,
  state: Snapshot,
  submit: () => Promise<void>,
  mounted: () => boolean,
): ComposerController {
  const current = () => slot.get() === state;
  const editable = () =>
    mounted() && current() && state.phase !== "unknown-create" && state.phase !== "unknown-save";
  const mapped: ComposerDraftState = {
    content: state.local.draft.content,
    recipientMemberIds: state.local.draft.recipientMemberIds,
    saveError: state.phase.startsWith("unknown-") ? null : state.error,
    saveOutcomeUnknown: state.phase === "unknown-save",
  };
  return {
    kind: "local",
    subscribe: slot.subscribe,
    getDraft: () => (current() ? mapped : inactive),
    isSubmitting: () => current() && slot.busy(),
    isReadOnly: () =>
      !current() || state.phase === "unknown-create" || state.phase === "unknown-save",
    setDraft(patch) {
      if (!editable()) return;
      const next = typeof patch === "function" ? patch(mapped) : patch;
      slot.update(state, {
        content: next.content ?? mapped.content,
        recipientMemberIds: next.recipientMemberIds ?? mapped.recipientMemberIds,
      });
    },
    replaceDraftText(before, after) {
      return editable() && mapped.content === before && slot.update(state, { content: after });
    },
    async submit() {
      if (editable() && !slot.busy() && state.phase === "edit") await submit();
    },
  };
}
