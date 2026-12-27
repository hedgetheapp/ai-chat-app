import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import { ConversationApiError, createOrOpenThread } from "./api";
import { explicitRecipients, storageBlocked } from "./composer";
import { matchesThread } from "./landing";
import { conversationSessionStore as store } from "./store";
import {
	type BoundThread,
	type PendingThreadSlot,
} from "./pending-thread-slot";
import type { ConversationMember } from "./types";
type Props = {
	slot: PendingThreadSlot;
	state: NonNullable<ReturnType<PendingThreadSlot["get"]>>;
	portal: HTMLElement;
	visible: boolean;
	eligibleRoot: () => boolean;
	members: readonly ConversationMember[];
	blocked: boolean;
	close: () => void;
	onSent: () => void;
};
export function PendingThreadPanel(props: Props) {
	const engine = useOutboxEngine(),
		snap = useOutboxSnapshot(),
		live = useRef<Props | null>(null),
		ime = useRef(false);
	useLayoutEffect(() => {
		live.current = props;
		return () => {
			live.current = null;
		};
	}, [props]);
	const { slot, state, portal, members, visible } = props;
	const { binding: b, draft } = state.local;
	const isEligible = (real: BoundThread | null) => {
		const v = live.current;
		if (
			!v ||
			!v.visible ||
			v.blocked ||
			v.slot !== slot ||
			slot.get()?.local !== state.local ||
			!v.eligibleRoot() ||
			!explicitRecipients(draft.recipientMemberIds, v.members) ||
			storageBlocked(engine.getSnapshot()) ||
			ime.current
		)
			return false;
		if (!real) return true;
		const existing = store.getViewState(real.id).composerDraft;
		return !real.archived && !existing.saveOutcomeUnknown;
	};
	const send = () =>
		slot.send(state, {
			eligible: isEligible,
			create: async () => {
				const t = await createOrOpenThread(b.parentId, b.rootMessageId);
				if (!matchesThread(t, b.parentId, b.projectId, b.rootMessageId))
					throw Error("unverified result");
				return { id: t.id, title: t.title, archived: t.is_archived === 1 };
			},
			refused: (e) =>
				e instanceof ConversationApiError &&
				e.status >= 400 &&
				e.status < 500 &&
				(e.code === "root_not_branchable" ||
					e.code === "conversation_archived"),
			remember: (t) =>
				store.expandThread(b.parentId, {
					verifiedParent: true,
					threadConversationId: t.id,
					rootMessageId: b.rootMessageId,
					title: t.title,
					isArchived: t.archived,
				}),
			lock: (id) => store.beginSend(id),
			enqueue: (id, content, member) =>
				engine.enqueue({
					conversation_id: id,
					content_md: content,
					recipients: [{ member_id: member }],
				}),
			markUnknown: (id) =>
				store.setComposerDraft(id, {
					saveOutcomeUnknown: true,
					saveError: "保存結果未確認。送信箱で確認してください。",
				}),
			complete: () => live.current?.onSent(),
		});
	const frozen = state.phase !== "edit",
		busy = slot.busy(),
		selected = draft.recipientMemberIds[0] ?? "";
	return createPortal(
		<section hidden={!visible} aria-label="スレッドの最初の投稿">
			<h3>{state.real?.title || "スレッドで話す"}</h3>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					if (!ime.current) void send();
				}}
			>
				<label>
					宛先
					<select
						value={selected}
						disabled={frozen || props.blocked}
						onChange={(e) =>
							slot.update(state, {
								recipientMemberIds: e.target.value ? [e.target.value] : [],
							})
						}
					>
						<option value="">宛先を選択</option>
						{members
							.filter((m) => !m.is_archived)
							.map((m) => (
								<option key={m.id} value={m.id}>
									{m.name}
								</option>
							))}
					</select>
				</label>
				<label>
					本文
					<textarea
						value={draft.content}
						readOnly={frozen}
						onCompositionStart={() => {
							ime.current = true;
						}}
						onCompositionEnd={() => {
							ime.current = false;
						}}
						onChange={(e) => slot.update(state, { content: e.target.value })}
					/>
				</label>
				<button
					type="submit"
					disabled={
						!visible ||
						frozen ||
						props.blocked ||
						storageBlocked(snap) ||
						!draft.content.trim() ||
						!explicitRecipients(draft.recipientMemberIds, members) ||
						state.real?.archived
					}
				>
					送信
				</button>
			</form>
			{state.error && <p role="alert">{state.error}</p>}
			<button type="button" disabled={busy} onClick={props.close}>
				閉じる
			</button>
			{!busy && slot.dirty() && (
				<button
					type="button"
					onClick={() => {
						if (window.confirm("この下書きを破棄しますか？"))
							slot.discard(state);
					}}
				>
					下書きを破棄
				</button>
			)}
		</section>,
		portal,
	);
}
