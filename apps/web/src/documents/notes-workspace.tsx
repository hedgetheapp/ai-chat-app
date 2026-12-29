import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { type CentralEditorControl, DocumentDetail } from "./document-detail-screen";
import {
  type CentralListSnapshot,
  DocumentList,
  type NoteSelectionIntent,
} from "./document-list-screen";
import "./style.css";

export type CentralNoteScope = {
  project: string | null;
  conversation: string | null;
  locked: boolean;
};

type Props = { scope: CentralNoteScope | null; name?: string; visible?: boolean };
type Record = { id: string; floor: number; generation: number };

export function NotesWorkspace({ scope, name, visible = true }: Props) {
  const previouslyBound = useRef(false);
  const validScope = !!scope && (scope.project === null || !!scope.conversation);
  useLayoutEffect(() => {
    if (validScope) previouslyBound.current = true;
  }, [validScope]);
  if (!scope || !validScope)
    return (
      <p role="status">
        現在の所属を確認できません。ノートは取得していません。
        {previouslyBound.current &&
          " 以前の編集面は終了し、保存結果未確認の内容を別の所属へ引き継ぎません。"}
      </p>
    );
  return (
    <BoundWorkspace
      key={JSON.stringify([scope.project, scope.conversation])}
      scope={scope}
      name={name}
      visible={visible}
    />
  );
}

function BoundWorkspace({
  scope,
  name,
  visible,
}: Omit<Props, "scope"> & { scope: CentralNoteScope }) {
  const [snapshot, setSnapshot] = useState<CentralListSnapshot>({ generation: 0, rows: null });
  const currentSnapshot = useRef(snapshot);
  const [selected, setSelected] = useState<string | null>(null);
  const currentSelected = useRef<string | null>(null);
  const [records, setRecords] = useState<readonly Record[]>([]);
  const controls = useRef(new Map<string, CentralEditorControl>());
  const [denied, setDenied] = useState<ReadonlySet<string>>(() => new Set());
  const [wideList, setWideList] = useState(true);
  const [narrow, setNarrow] = useState<"list" | "editor">("list");
  const [blocked, setBlocked] = useState(false);
  const listId = useId();
  const alive = useRef(true);
  const currentScope = useRef({ scope, visible });
  const request = useRef(0);
  const pending = useRef<{
    previous: string;
    intent: NoteSelectionIntent;
    resume: () => boolean;
  } | null>(null);
  const [waitingForRows, setWaitingForRows] = useState(false);
  const forgetPending = useCallback(() => {
    if (!pending.current) return;
    pending.current = null;
    setWaitingForRows(false);
    setBlocked(false);
  }, []);
  const floors = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      pending.current = null;
      currentSnapshot.current = { generation: currentSnapshot.current.generation, rows: null };
      request.current++;
    };
  }, []);
  useLayoutEffect(() => {
    currentScope.current = { scope, visible };
    if (!visible || scope.locked) {
      forgetPending();
      request.current++;
    }
  }, [scope, visible, forgetPending]);

  const registerCentralControl = useCallback(
    (id: string, control: CentralEditorControl | null) => {
      if (control) controls.current.set(id, control);
      else controls.current.delete(id);
      // Cancel at the first observed input (or owner loss), not just at resume:
      // a later autosave must never resurrect the previous choice.
      if (
        pending.current?.previous === id &&
        (!control || (control.hasUnsavedInput ? control.hasUnsavedInput() : !control.canReplace()))
      )
        forgetPending();
    },
    [forgetPending],
  );
  const markDenied = useCallback((id: string, failure: boolean) => {
    setDenied((prior) => {
      if (prior.has(id) === failure) return prior;
      const next = new Set(prior);
      if (failure) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const onSnapshot = useCallback(
    (next: CentralListSnapshot) => {
      if (!alive.current || next.generation < currentSnapshot.current.generation) return;
      currentSnapshot.current = next;
      setSnapshot(next);
      if (next.rows) {
        // Even if React batches two snapshots, an intervening omission/revision
        // regression is terminal for this request.
        const target = pending.current?.intent;
        if (
          target &&
          !next.rows.some(
            (row) =>
              row.id === target.id &&
              row.revision >= Math.max(target.revision, floors.current.get(target.id) ?? 0),
          )
        )
          forgetPending();
        for (const row of next.rows) {
          const floor = floors.current.get(row.id);
          if (floor !== undefined && row.revision > floor) floors.current.set(row.id, row.revision);
        }
        setRecords((old) =>
          old.map((item) => {
            const row = next.rows?.find((candidate) => candidate.id === item.id);
            return row && row.revision > item.floor
              ? {
                  id: item.id,
                  floor: Math.max(item.floor, row.revision),
                  generation: next.generation,
                }
              : item;
          }),
        );
      }
    },
    [forgetPending],
  );

  useLayoutEffect(() => {
    const waiting = pending.current;
    if (!waiting || !snapshot.rows || currentSnapshot.current !== snapshot) return;
    forgetPending(); // Consume before selection; an absent/stale row is final.
    const editor = controls.current.get(waiting.previous);
    if (!editor || (editor.hasUnsavedInput ? editor.hasUnsavedInput() : !editor.canReplace()))
      return;
    waiting.resume();
  }, [snapshot, forgetPending]);

  function choose(intent: NoteSelectionIntent) {
    forgetPending();
    const selectionRequest = ++request.current;
    const previous = currentSelected.current;
    const conversation = currentScope.current.scope.conversation;
    const ownsChoice = () => {
      const current = currentScope.current;
      return (
        alive.current &&
        request.current === selectionRequest &&
        currentSelected.current === previous &&
        current.visible &&
        !current.scope.locked &&
        current.scope.project === intent.project &&
        current.scope.conversation === conversation
      );
    };
    const validate = () => {
      if (!ownsChoice()) return null;
      const proof = currentSnapshot.current;
      if (!proof.rows) return "waiting" as const;
      const row = proof.rows.find((item) => item.id === intent.id);
      return row && row.revision >= Math.max(intent.revision, floors.current.get(intent.id) ?? 0)
        ? { row, generation: proof.generation }
        : null;
    };
    const proceed = (): boolean => {
      const valid = validate();
      if (!valid || valid === "waiting") return false;
      // Invalidate every retained copy of this continuation, including duplicate calls.
      request.current++;
      floors.current.set(intent.id, valid.row.revision);
      currentSelected.current = intent.id;
      setSelected(intent.id);
      setRecords((old) => {
        const prior = old.find((item) => item.id === intent.id);
        const next = {
          id: intent.id,
          floor: Math.max(prior?.floor ?? 0, intent.revision, valid.row.revision),
          generation:
            prior && valid.row.revision <= prior.floor ? prior.generation : valid.generation,
        };
        return prior ? old.map((item) => (item.id === next.id ? next : item)) : [...old, next];
      });
      if (intent.reason !== "initial") setNarrow("editor");
      setBlocked(false);
      return true;
    };
    const initial = validate();
    if (!initial || initial === "waiting") return;
    if (previous === null || previous === intent.id) {
      proceed();
      return;
    }
    const control = controls.current.get(previous);
    if (!control) {
      setBlocked(true);
      return;
    }
    if (control.canReplace()) {
      proceed();
      return;
    }
    // On a narrow screen, show the current editor while its existing leave
    // dialog decides. Cancelling or busy/unknown leaves the selection unchanged.
    setNarrow("editor");
    setBlocked(true);
    let decided = false;
    control.requestLeave(() => {
      if (decided || !ownsChoice()) return false;
      decided = true;
      // Accept the owner's decision, not a prediction that B can be opened.
      // The editor releases only the confirmed draft in this same callback turn.
      if (!currentSnapshot.current.rows) {
        pending.current = { previous, intent, resume: proceed };
        setWaitingForRows(true);
      } else if (!proceed()) {
        // B has disappeared or regressed. Stay on A but honor its discard.
        setBlocked(false);
      }
      return true;
    });
  }
  function canMove(id: string) {
    const current = currentScope.current;
    if (
      !current.visible ||
      current.scope.locked ||
      !currentSnapshot.current.rows?.some((row) => row.id === id)
    )
      return false;
    const editor = controls.current.get(id);
    return !records.some((item) => item.id === id) || editor?.canMove() === true;
  }
  function onRelease(id: string) {
    // Called by the existing list source only after a successful move.
    // Do not release a retained draft if its state changed in the meantime.
    const editor = controls.current.get(id);
    if (!editor?.canReplace()) return;
    forgetPending();
    floors.current.delete(id);
    request.current++;
    setRecords((old) => old.filter((item) => item.id !== id));
    if (currentSelected.current === id) {
      currentSelected.current = null;
      setSelected(null);
      setNarrow("list");
    }
  }
  function canCreate() {
    if (
      !currentScope.current.visible ||
      currentScope.current.scope.locked ||
      !currentSnapshot.current.rows
    )
      return false;
    const id = currentSelected.current;
    if (id === null || controls.current.get(id)?.canReplace() === true) return true;
    setBlocked(true);
    setNarrow("editor");
    return false;
  }
  const hasEditor = selected !== null;
  const listOpen = !hasEditor || wideList;
  const narrowPane = hasEditor ? narrow : "list";

  return (
    <section
      className="central-notes"
      aria-label="中央ノート"
      data-wide-list={listOpen ? "open" : "closed"}
      data-narrow-pane={narrowPane}
      data-has-editor={hasEditor ? "true" : "false"}
    >
      <header className="central-notes-bar">
        <button
          type="button"
          className="central-notes-wide-toggle"
          aria-controls={listId}
          aria-expanded={listOpen}
          aria-label={listOpen ? "ノート一覧を閉じる" : "ノート一覧を開く"}
          disabled={!hasEditor}
          onClick={() => setWideList((open) => !open)}
        >
          ≡
        </button>
        <button
          type="button"
          className="central-notes-narrow-toggle"
          aria-controls={listId}
          aria-expanded={narrowPane === "list"}
          aria-label={narrowPane === "editor" ? "一覧へ戻る" : "編集面へ戻る"}
          disabled={!hasEditor}
          onClick={() => setNarrow((pane) => (pane === "list" ? "editor" : "list"))}
        >
          ≡
        </button>
      </header>
      {waitingForRows && (
        <button
          type="button"
          onClick={() => {
            request.current++;
            forgetPending();
          }}
        >
          ノートの切替を取り消す
        </button>
      )}
      {blocked && !waitingForRows && (
        <p role="status">保存・入力を確認してから別のノートを選んでください。</p>
      )}
      <div className="central-notes-panes">
        <section className="central-notes-list" id={listId} aria-label="ノート一覧">
          <div className="central-notes-list-inner">
            <DocumentList
              project={scope.project}
              name={name}
              archivedProject={scope.locked}
              selection={{
                createdInPlace: true,
                selectedId: selected,
                enabled: visible,
                onSelect: choose,
                onSnapshot,
                deniedIds: denied,
                canCreate,
                canMove,
                onRelease,
              }}
            />
          </div>
        </section>
        <section className="central-notes-editor" aria-label="ノート編集">
          {hasEditor &&
            !(snapshot.rows ?? snapshot.unaffectedEditors)?.some((row) => row.id === selected) && (
              <p role="status">現在のノートを確認できません。入力は同じ所属の内部で保持します。</p>
            )}
          {records.map((item) => {
            const active = selected === item.id;
            const listed = (snapshot.rows ?? snapshot.unaffectedEditors)?.find(
              (row) => row.id === item.id,
            );
            return (
              <div key={item.id} hidden={!active} inert={!active}>
                <DocumentDetail
                  id={item.id}
                  surface="central"
                  chrome="full"
                  registerCentralControl={registerCentralControl}
                  panelProof={{
                    ready: () => markDenied(item.id, false),
                    fail: () => markDenied(item.id, true),
                  }}
                  readScope={{
                    project: scope.project,
                    conversation: scope.conversation ?? undefined,
                    revision: item.generation,
                    minimumRevision: Math.max(item.floor, listed?.revision ?? item.floor),
                    generation: String(item.generation),
                    displayAllowed: !!listed && listed.revision >= item.floor,
                    locked: scope.locked,
                    active,
                  }}
                />
              </div>
            );
          })}
        </section>
      </div>
    </section>
  );
}
