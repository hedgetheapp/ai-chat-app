import type { FactoryEvidenceResponse } from "@ai-chat-app/shared";
import { Check, ChevronRight, ExternalLink, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ApiHttpError } from "../lib/api-client";
import { fetchBoard } from "./api";
import { type CaseDecision, decideCase, readCaseEvidence } from "./case-evidence-api";
import type { SectionCard } from "./types";
import "./case-evidence.css";

const ci = { green: "緑", red: "赤", pending: "待機" };
const writes = new Set<string>();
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

export function CaseEvidenceCard({
  card,
  stale,
  scope,
  refresh,
  announce,
  source,
  children,
}: {
  card: SectionCard;
  stale: boolean;
  scope: string;
  refresh: () => void;
  announce: (message: string) => void;
  source?: ReactNode;
  children: ReactNode;
}) {
  const id = card.card_key;
  const [entry, setEntry] = useState<{
    pack: FactoryEvidenceResponse;
    row: SectionCard;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [attempt, retry] = useState(0);
  const owner = useRef<AbortController | null>(null);
  const revision = card.case_info?.revision;
  // The parent keys this component by scope, case and revision; display-only
  // changes do not invalidate reads or close an open detail drawer.
  const initialRow = useRef(card);
  useEffect(() => {
    const ctrl = new AbortController();
    owner.current = ctrl;
    const load = async () => {
      // A manual recovery must reacquire both the decision revision and the evidence.
      const row = attempt === 0 ? initialRow.current : await fetchRow(scope, id, ctrl.signal);
      const pack = await readCaseEvidence(id, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setFailed(false);
      setEntry(pack && row?.case_info ? { pack, row } : null);
    };
    void load().catch(() => {
      if (!ctrl.signal.aborted) setFailed(true);
    });
    return () => ctrl.abort();
  }, [id, scope, attempt]);

  async function send(decision: CaseDecision) {
    const ctrl = owner.current;
    const shownRevision = entry?.row.case_info?.revision;
    if (
      !entry ||
      !eligible(entry.row) ||
      !shownRevision ||
      !ctrl ||
      ctrl.signal.aborted ||
      writes.has(id) ||
      busy ||
      stale ||
      failed ||
      !revision
    )
      return;
    writes.add(id);
    setBusy(true);
    setNotice("");
    let message = "";
    let expectAdvance = true;
    try {
      try {
        await decideCase(id, shownRevision, decision);
        message = decision === "approve" ? "承認しました" : "差し戻しました";
      } catch (error) {
        expectAdvance = error instanceof ApiHttpError && error.status === 409;
        message = expectAdvance ? "最新の状態に更新しました" : "操作結果を再取得しました";
      }
      // Never infer a transition from a successful POST, a 409 or a lost response.
      // A later board read must never attach its newer revision to older evidence.
      const row = await fetchRow(scope, id, ctrl.signal);
      const pack = await readCaseEvidence(id, ctrl.signal);
      if (!ctrl.signal.aborted) {
        if (expectAdvance && eligible(row) && row.case_info!.revision <= shownRevision)
          throw new Error("New revision not visible");
        setEntry(pack && row?.case_info ? { pack, row } : null);
        setFailed(false);
        if (!pack || !eligible(row)) setOpen(false);
        setNotice(message);
        announce(message);
      }
    } catch {
      if (!ctrl.signal.aborted) {
        setFailed(true);
        setNotice("再取得できませんでした");
        announce("再取得できませんでした");
      }
    } finally {
      writes.delete(id);
      if (!ctrl.signal.aborted) setBusy(false);
      refresh();
    }
  }

  const retryButton = (
    <button
      type="button"
      onClick={() => {
        setOpen(false);
        setFailed(false);
        setEntry(null);
        retry((n) => n + 1);
      }}
    >
      再取得
    </button>
  );
  if (!entry)
    return (
      <>
        {children}
        {failed && <p role="alert">証拠を取得できませんでした。{retryButton}</p>}
      </>
    );
  const { pack, row } = entry;
  const controls = eligible(row) ? (
    <Controls disabled={stale || busy || failed} decide={(d) => void send(d)} />
  ) : null;
  return (
    <article className="u32-card w13-card" data-card={id} data-section={row.section}>
      <button type="button" className="w13-open" onClick={() => setOpen(true)}>
        <span className="w13-top">
          <span className="w13-badge" data-section={row.section}>
            {badge(row)}
          </span>
          <span>
            {row.section === "working" ? (
              row.member_name
            ) : (
              <>
                {pack.pr_number != null ? `#${pack.pr_number} · ` : ""}詳細
                <ChevronRight size={13} />
              </>
            )}
          </span>
        </span>
        <strong>{row.title}</strong>
        <span className="w13-summary">
          {pack.summary_lines[0] ?? row.case_info?.condition_text}
        </span>
      </button>
      {controls}
      {failed && <p role="alert">再取得できませんでした。{retryButton}</p>}
      {open && (
        <EvidencePanel
          card={row}
          pack={pack}
          revision={row.case_info!.revision}
          controls={controls}
          source={source}
          close={() => setOpen(false)}
          notice={notice}
        />
      )}
    </article>
  );
}

function eligible(row?: SectionCard): row is SectionCard {
  return (
    row?.card_type === "case" &&
    row.section === "awaiting_action" &&
    row.case_info?.waiting_on === "self" &&
    row.case_info.revision > 0
  );
}

async function fetchRow(scope: string, id: string, signal: AbortSignal) {
  const board = await fetchBoard(scope, signal);
  return board.sections
    ?.flatMap((section) => section.cards)
    .find((row) => row.card_type === "case" && row.card_key === id);
}
