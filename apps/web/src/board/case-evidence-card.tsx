import type { FactoryEvidenceResponse } from "@ai-chat-app/shared";
import { Check, ChevronRight, ExternalLink, X } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiHttpError, isRecord } from "../lib/api-client";
import { fetchBoard } from "./api";
import {
  type CaseDecision,
  decideCase,
  isCaseRevision,
  readCaseEvidence,
} from "./case-evidence-api";
import type { SectionCard } from "./types";
import "./case-evidence.css";

const ci = { green: "緑", red: "赤", pending: "待機" };
const badge = (card: SectionCard) =>
  card.section === "awaiting_action"
    ? "要判断"
    : card.section === "working"
      ? "実行中"
      : card.status_label;

function driveLink(ref: string | null | undefined) {
  if (!ref) return null;
  try {
    const url = new URL(ref);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      ["drive.google.com", "docs.google.com"].includes(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function Controls({
  disabled,
  decide,
}: {
  disabled: boolean;
  decide: (value: CaseDecision) => void;
}) {
  return (
    <div className="w13-choices">
      <button type="button" disabled={disabled} onClick={() => decide("reject")}>
        差し戻す
      </button>
      <button type="button" disabled={disabled} onClick={() => decide("approve")}>
        <Check size={16} aria-hidden="true" />
        承認
      </button>
    </div>
  );
}

function EvidencePanel({
  card,
  pack,
  revision,
  controls,
  close,
  source,
  notice,
}: {
  card: SectionCard;
  pack: FactoryEvidenceResponse;
  revision: number;
  controls: ReactNode;
  close: () => void;
  source: ReactNode;
  notice: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const link = driveLink(pack.evidence_ref);
  const occurrences = new Map<string, number>();
  return (
    <dialog ref={ref} className="w13-panel" aria-label="証拠詳細" onCancel={close}>
      <header>
        <span className="w13-badge" data-section={card.section}>
          {badge(card)}
        </span>
        <strong>証拠詳細</strong>
        <button type="button" aria-label="閉じる" onClick={close}>
          <X size={18} />
        </button>
      </header>
      <section>
        <div className="w13-block">
          <h3>{card.title}</h3>
          {pack.summary_lines.length > 0 && (
            <ul>
              {pack.summary_lines.map((line) => {
                const occurrence = (occurrences.get(line) ?? 0) + 1;
                occurrences.set(line, occurrence);
                return <li key={JSON.stringify([pack.id, line, occurrence])}>{line}</li>;
              })}
            </ul>
          )}
        </div>
        <dl className="w13-block">
          <dt>ID</dt>
          <dd>{pack.task_id}</dd>
          <dt>PR</dt>
          <dd>
            {pack.pr_number != null ? `#${pack.pr_number} · ` : ""}R{pack.round}
          </dd>
          <dt>SHA</dt>
          <dd>{pack.head_sha}</dd>
          <dt>判定</dt>
          <dd>
            {pack.verdict} · CI {ci[pack.ci_status]}
          </dd>
          <dt>版</dt>
          <dd>rev.{revision}</dd>
        </dl>
        {link && (
          <a className="w13-link" href={link} target="_blank" rel="noreferrer">
            UI 比較スクショ（Drive）
            <ExternalLink size={15} />
          </a>
        )}
        {source}
      </section>
      {(notice || controls) && (
        <footer>
          {notice && <p role="status">{notice}</p>}
          {controls}
        </footer>
      )}
    </dialog>
  );
}

type EvidenceSnapshot = Awaited<ReturnType<typeof readCaseEvidence>>;
type BoundEvidence = { row: SectionCard; snapshot: EvidenceSnapshot; epoch: number };

export type RecoveryNotice = {
  operation: symbol;
  caseId: string;
  revision: number;
  epoch: number;
  target?: BoundEvidence;
};

export type RecoveryEvents = {
  begin: (operation: symbol) => void;
  pending: (notice: RecoveryNotice) => void;
  displayed: (notice: RecoveryNotice, row: SectionCard) => (() => void) | undefined;
  finish: (operation: symbol, message: string) => void;
};

// Reconciliation fences survive a row moving to another section or a scope
// change. A read started during an unresolved write cannot authorize another
// write after that operation has settled.
type CaseGate = { revision: number; writing: boolean; epoch: number };
const emptyGate: CaseGate = { revision: 0, writing: false, epoch: 0 };
const gates = new Map<string, CaseGate>();
const listeners = new Set<() => void>();
function gateFor(id: string) {
  return gates.get(id) ?? emptyGate;
}
function subscribeGate(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function changeGate(id: string, next: CaseGate) {
  const current = gateFor(id);
  if (
    current.revision === next.revision &&
    current.writing === next.writing &&
    current.epoch === next.epoch
  )
    return;
  gates.set(id, next);
  for (const listener of listeners) listener();
}
function observeRevision(id: string, revision: number) {
  const current = gateFor(id);
  if (revision > current.revision) changeGate(id, { ...current, revision });
}
function beginWrite(id: string, revision: number, epoch: number) {
  const current = gateFor(id);
  if (current.writing || revision < current.revision || epoch !== current.epoch) return false;
  changeGate(id, { ...current, revision, writing: true });
  return true;
}
function endWrite(id: string) {
  const current = gateFor(id);
  changeGate(id, { ...current, writing: false, epoch: current.epoch + 1 });
}

function revisionOf(row?: SectionCard) {
  const revision = row?.case_info?.revision;
  return isCaseRevision(revision) ? revision : undefined;
}

export function sameRow(a: SectionCard, b: SectionCard) {
  return (
    a.card_type === "case" &&
    b.card_type === "case" &&
    a.card_key === b.card_key &&
    revisionOf(a) === revisionOf(b) &&
    a.status === b.status &&
    a.section === b.section &&
    a.case_info?.waiting_on === b.case_info?.waiting_on
  );
}

function eligible(row: SectionCard) {
  return (
    row.card_type === "case" &&
    row.section === "awaiting_action" &&
    row.case_info?.waiting_on === "self" &&
    revisionOf(row) !== undefined
  );
}

async function fetchRow(scope: string, id: string, signal: AbortSignal) {
  const board = await fetchBoard(scope, signal);
  return board.sections
    ?.flatMap((section) => section.cards)
    .find((row) => row.card_type === "case" && row.card_key === id);
}

// Every entry point uses this same bounded reconciliation. Never promote an
// evidence revision into a board row: the row supplies state/eligibility, and
// the server snapshot supplies both the evidence and its actual revision.
async function reconcile(
  scope: string,
  id: string,
  signal: AbortSignal,
  epoch: number,
  initial?: SectionCard,
): Promise<BoundEvidence> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      signal.throwIfAborted();
      const row = (attempt === 0 && initial) || (await fetchRow(scope, id, signal));
      signal.throwIfAborted();
      const revision = revisionOf(row);
      if (!row || row.card_type !== "case" || row.card_key !== id || revision === undefined)
        throw new Error("Case row unavailable");
      observeRevision(id, revision);
      const snapshot = await readCaseEvidence(id, signal);
      signal.throwIfAborted();
      observeRevision(id, snapshot.revision);
      if (snapshot.revision !== revision || revision < gateFor(id).revision)
        throw new Error("Case evidence version mismatch");
      return { row, snapshot, epoch };
    } catch (error) {
      if (signal.aborted || attempt === 1) throw error;
    }
  }
  throw new Error("Case evidence unavailable");
}

export function CaseEvidenceCard({
  card,
  stale,
  displayed,
  scope,
  refresh,
  recovery,
  recoveryEvents,
  source,
  children,
}: {
  card: SectionCard;
  stale: boolean;
  displayed: boolean;
  scope: string;
  refresh: () => void;
  recovery: RecoveryNotice | null;
  recoveryEvents: RecoveryEvents;
  source?: ReactNode;
  children: ReactNode;
}) {
  const id = card.card_key;
  const gate = useSyncExternalStore(subscribeGate, () => gateFor(id));
  const [entry, setEntry] = useState<BoundEvidence | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [attempt, retry] = useState(0);
  const owner = useRef<AbortController | null>(null);
  // Row keys this component by case, scope, revision and eligibility.
  const initialRow = useRef(card);
  useEffect(() => {
    const ctrl = new AbortController();
    owner.current = ctrl;
    void reconcile(
      scope,
      id,
      ctrl.signal,
      gateFor(id).epoch,
      attempt === 0 ? initialRow.current : undefined,
    ).then(
      (next) => {
        if (ctrl.signal.aborted) return;
        setEntry(next);
        setFailed(false);
        if (!sameRow(next.row, initialRow.current)) refresh();
      },
      () => {
        if (ctrl.signal.aborted) return;
        setEntry(null);
        setFailed(true);
        refresh();
      },
    );
    return () => ctrl.abort();
  }, [id, scope, attempt, refresh]);

  const bound =
    entry &&
    sameRow(entry.row, card) &&
    entry.snapshot.revision === revisionOf(card) &&
    entry.snapshot.revision >= gate.revision &&
    entry.epoch === gate.epoch
      ? entry
      : null;
  const pack = bound?.snapshot.evidences[0];
  const reportDisplayed = recoveryEvents.displayed;
  // Do not acknowledge a recovery from the read promise. Only a committed,
  // visible Row with a bound post-write snapshot can prove display convergence.
  useLayoutEffect(() => {
    if (
      !recovery ||
      recovery.caseId !== id ||
      !bound ||
      !pack ||
      !displayed ||
      stale ||
      busy ||
      gate.writing ||
      bound.epoch !== recovery.epoch ||
      bound.snapshot.revision < recovery.revision
    )
      return;
    const target = recovery.target;
    if (
      target &&
      (bound.snapshot.revision < target.snapshot.revision ||
        (bound.snapshot.revision === target.snapshot.revision &&
          (!sameRow(bound.row, target.row) || pack.id !== target.snapshot.evidences[0]?.id)))
    )
      return;
    // A higher revision is acceptable only as an independently bound new pair.
    return reportDisplayed(recovery, bound.row);
  }, [recovery, id, bound, pack, displayed, stale, busy, gate.writing, reportDisplayed]);

  async function send(decision: CaseDecision) {
    const ctrl = owner.current;
    if (
      !bound ||
      !pack ||
      !eligible(card) ||
      !ctrl ||
      ctrl.signal.aborted ||
      busy ||
      stale ||
      failed ||
      !beginWrite(id, bound.snapshot.revision, bound.epoch)
    )
      return;
    const shownRevision = bound.snapshot.revision;
    const operation = Symbol();
    recoveryEvents.begin(operation);
    setBusy(true);
    setNotice("");
    let message: string;
    let conflict: RecoveryNotice | undefined;
    try {
      try {
        observeRevision(id, await decideCase(id, shownRevision, decision));
        message = decision === "approve" ? "承認しました" : "差し戻しました";
      } catch (error) {
        if (error instanceof ApiHttpError && error.status === 409) {
          const raw = error.raw;
          const current = isRecord(raw) ? raw.current_revision : undefined;
          observeRevision(
            id,
            isCaseRevision(current) ? Math.max(current, shownRevision + 1) : shownRevision + 1,
          );
          conflict = {
            operation,
            caseId: id,
            revision: gateFor(id).revision,
            epoch: gateFor(id).epoch + 1,
          };
          // The POST is not owned by this Row's read controller. A normal
          // same-scope revision replacement may abort the old Row before the
          // 409 arrives. Let the parent's operation token decide ownership;
          // the aborted controller still prevents old reads and local state.
          recoveryEvents.pending(conflict);
          message = "";
        } else {
          // A malformed 200 receipt is not proof of a decision result either.
          // Reacquire the row and evidence without guessing the state.
          if (error instanceof ApiHttpError && error.status === 200)
            observeRevision(id, shownRevision + 1);
          message = "操作結果を再取得しました";
        }
      }
      if (ctrl.signal.aborted) return;
      const next = await reconcile(scope, id, ctrl.signal, gateFor(id).epoch + 1);
      if (ctrl.signal.aborted) return;
      setEntry(next);
      setFailed(false);
      if (!sameRow(next.row, card) || !next.snapshot.evidences.length) setOpen(false);
      if (conflict) {
        // Reconciliation alone is not display completion. The parent keeps
        // this target across the normal version/section-driven Row remount.
        recoveryEvents.pending({ ...conflict, target: next });
      } else {
        setNotice(message);
        recoveryEvents.finish(operation, message);
      }
    } catch {
      if (!ctrl.signal.aborted) {
        setEntry(null);
        setFailed(true);
        setOpen(false);
        setNotice("再取得できませんでした");
        recoveryEvents.finish(operation, "再取得できませんでした");
      }
    } finally {
      endWrite(id);
      if (!ctrl.signal.aborted) setBusy(false);
      // The parent owns section membership and eligibility. Its next row
      // must agree with a bound snapshot before controls are enabled.
      refresh();
    }
  }

  const retryButton = (
    <button
      type="button"
      disabled={busy || gate.writing}
      onClick={() => {
        owner.current?.abort();
        setOpen(false);
        setFailed(false);
        setEntry(null);
        retry((n) => n + 1);
      }}
    >
      再取得
    </button>
  );
  if (!bound || !pack)
    return (
      <>
        {children}
        {failed ? (
          <p role="alert">再取得できませんでした。{retryButton}</p>
        ) : entry && !bound ? (
          <p role="status">案件情報の再確認が必要です。{retryButton}</p>
        ) : null}
      </>
    );
  const controls = eligible(card) ? (
    <Controls
      disabled={stale || busy || failed || gate.writing}
      decide={(decision) => void send(decision)}
    />
  ) : null;
  return (
    <article className="u32-card w13-card" data-card={id} data-section={card.section}>
      <button type="button" className="w13-open" onClick={() => setOpen(true)}>
        <span className="w13-top">
          <span className="w13-badge" data-section={card.section}>
            {badge(card)}
          </span>
          <span>
            {card.section === "working" ? (
              card.member_name
            ) : (
              <>
                {pack.pr_number != null ? `#${pack.pr_number} · ` : ""}詳細
                <ChevronRight size={13} />
              </>
            )}
          </span>
        </span>
        <strong>{card.title}</strong>
        <span className="w13-summary">
          {pack.summary_lines[0] ?? card.case_info?.condition_text}
        </span>
      </button>
      {controls}
      {open && (
        <EvidencePanel
          card={card}
          pack={pack}
          revision={bound.snapshot.revision}
          controls={controls}
          source={source}
          close={() => setOpen(false)}
          notice={notice}
        />
      )}
    </article>
  );
}
