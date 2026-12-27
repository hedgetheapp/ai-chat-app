import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Markdown } from "../components/markdown";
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
import type { PendingOriginDisplay } from "./pending-thread-origin";
type Props = {
	slot: PendingThreadSlot;
	state: NonNullable<ReturnType<PendingThreadSlot["get"]>>;
	portal: HTMLElement;
	visible: boolean;
	eligibleRoot: () => boolean;
	/** Presentation-only read, never a send prerequisite or source of recipients. */
	readOrigin?: () => PendingOriginDisplay | null;
	members: readonly ConversationMember[];
	blocked: boolean;
	close: () => void;
	onSent: () => void;
};
/** Guard only the new display; the existing sending/ownership code remains separate. */
function originGeneration(snapshot: ReturnType<typeof useOutboxSnapshot>): number | null {
	const meta = snapshot.meta;
	if (storageBlocked(snapshot) || !meta || meta.auth_paused !== false ||
		meta.logged_out !== false || !Number.isSafeInteger(meta.auth_generation) ||
		meta.auth_generation < 1) return null;
	return meta.auth_generation;
}

function PendingOriginCard({ props }: { props: Props }) {
	const engine = useOutboxEngine();
	const snap = useOutboxSnapshot();
	const activation = props.state.local.binding.activation;
	const [grant, setGrant] = useState<{
		engine: typeof engine;
		activation: symbol;
		generation: number | null;
	} | null>(null);
	useLayoutEffect(() => {
		const read = () => {
			try { return originGeneration(engine.getSnapshot()); } catch { return null; }
		};
		const generation = read();
		setGrant({ engine, activation, generation });
		// Once unknown or revoked, never restore the old origin card from cached text.
		const unsub = engine.subscribeSnapshot(next => {
			if (originGeneration(next) !== generation || read() !== generation) {
				setGrant(old => old?.engine === engine && old.activation === activation
					? { ...old, generation: null } : old);
			}
		});
		if (read() !== generation) setGrant({ engine, activation, generation: null });
		return unsub;
	}, [activation, engine]);

	const fresh = () => {
		try { return originGeneration(engine.getSnapshot()); } catch { return null; }
	};
	if (!props.visible || props.blocked || props.state.phase !== "edit" ||
		props.slot.get() !== props.state || !grant || grant.engine !== engine || grant.activation !== activation ||
		grant.generation === null || grant.generation !== originGeneration(snap) ||
		grant.generation !== fresh() || !props.readOrigin) return null;
	let origin: PendingOriginDisplay | null;
	try {
		origin = props.eligibleRoot() ? props.readOrigin() : null;
	} catch {
		return null;
	}
	if (!origin) return null;
	return (
		<div aria-label="分岐元" className="min-w-0 border-b border-border bg-surface px-3 py-2.5 text-xs">
			<p className="flex flex-wrap items-center gap-2 text-muted-foreground">
				<span>分岐元：</span>
				<strong className="font-medium text-foreground">{origin.speaker}</strong>
			</p>
			{/* Use the existing body renderer, not raw Markdown syntax or a new note access route. */}
			<div className="mt-1.5 max-h-48 overflow-auto break-words"><Markdown content={origin.content} /></div>
			{origin.candidateHint && props.state.local.draft.recipientMemberIds.length === 0 && (
				<p className="mt-1 text-muted-foreground">起点メンバー（選択候補・未選択）：{origin.candidateHint}</p>
			)}
		</div>
	);
}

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
		<section hidden={!visible} aria-label="スレッドの最初の投稿" className="min-w-0 rounded-[var(--radius-md)] border border-border-strong bg-background">
			<h3 className="border-b border-border px-3 py-2 text-sm font-semibold">{state.real?.title || "スレッドで話す"}</h3>
			{props.readOrigin && <PendingOriginCard props={props} />}
			<form
				className="shrink-0 space-y-2 border-t border-border bg-surface p-3"
				onSubmit={(e) => {
					e.preventDefault();
					if (!ime.current) void send();
				}}
			>
				<label className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
					宛先
					<select
						className="min-h-8 min-w-0 flex-1 rounded-[var(--radius-md)] border border-input bg-surface px-2 py-1 text-xs text-foreground"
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
				<label className="block min-w-0 text-xs text-muted-foreground">
					本文
					<textarea
						className="min-h-[44px] w-full min-w-0 resize-y rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm text-foreground"
						rows={2}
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
					className="min-h-[var(--size-touch-target-min)] rounded-[var(--radius-md)] border border-border px-3 py-1 text-sm"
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
