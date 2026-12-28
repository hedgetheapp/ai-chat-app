import { Pin, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Refusal } from "../tasks/api";
import { type Detail, docPath, setFavorite, write } from "./documents-api";
export function Dialog({
  title,
  children,
  close,
  className,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <h3>{title}</h3>
      {children}
    </dialog>
  );
}
export function Actions({
  doc,
  readonly,
  refresh,
  headerSlot,
  showFavorite = false,
  onHold,
}: {
  doc: Detail;
  readonly: boolean;
  refresh: () => Promise<Detail | undefined>;
  headerSlot?: HTMLElement | null;
  showFavorite?: boolean;
  onHold?: (held: boolean) => void;
}) {
  const [dialog, D] = useState<{ action: "promote" | "archive"; snapshot: Detail } | null>(null),
    [busy, B] = useState(false),
    [unknown, U] = useState(false),
    [message, M] = useState(""),
    [desired, P] = useState<boolean | null>(null);
  const lock = useRef(false);
  async function sync() {
    const latest = await refresh();
    if (latest) {
      U(false);
      onHold?.(false);
      P(null);
      M("最新の状態を取得しました");
    }
  }
  async function submit(
    action: "promote" | "archive" | "pinned" | "favorite",
    snap: Detail,
    pin?: boolean,
  ) {
    if (readonly || lock.current || unknown) return;
    lock.current = true;
    B(true);
    D(null);
    onHold?.(true);
    let needsCheck = false;
    P(action === "pinned" ? (pin ?? null) : null);
    M("送信中");
    try {
      if (action === "favorite") {
        await setFavorite(snap, !snap.is_favorite);
      } else
        await write(
          `${docPath(snap.id)}/${action}`,
          "POST",
          {
            expected_revision: snap.revision,
            ...(pin !== undefined && { is_pinned_context: pin }),
          },
          snap.id,
        );
      if (!(await refresh())) throw new Error("reload");
      P(null);
      M("保存しました");
    } catch (e) {
      if (e instanceof Refusal) {
        M(`変更できませんでした：${e.code}`);
        P(null);
        if (e.status === 409) {
          if (!(await refresh())) {
            needsCheck = true;
            U(true);
          }
        }
      } else {
        needsCheck = true;
        U(true);
        M("変更できたか確認できません");
      }
    } finally {
      if (!needsCheck) onHold?.(false);
      lock.current = false;
      B(false);
    }
  }
  const disabled = busy || unknown;
  const aiReferenceOn = doc.doc_status === "canonical" && doc.is_pinned_context === 1;
  const toggles = (
    <>
      {showFavorite && (
        <button
          type="button"
          className="s18-note-favorite"
          aria-label="お気に入り"
          aria-pressed={!!doc.is_favorite}
          disabled={readonly || disabled || doc.doc_status === "archived"}
          onClick={() => void submit("favorite", doc)}
        >
          <Pin size={14} fill={doc.is_favorite ? "currentColor" : "none"} aria-hidden="true" />{" "}
          お気に入り
        </button>
      )}
      {doc.project_id && (
        <p>
          <Sparkles size={14} aria-hidden="true" />{" "}
          {doc.doc_status === "archived" ? (
            "アーカイブ済みのため自動参照は OFF です"
          ) : readonly ? (
            `自動参照：${aiReferenceOn ? "ON" : "OFF"}`
          ) : (
            <label>
              <input
                type="checkbox"
                role="switch"
                aria-checked={desired ?? aiReferenceOn}
                checked={desired ?? aiReferenceOn}
                disabled={disabled || doc.doc_status !== "canonical"}
                onChange={(e) => void submit("pinned", doc, e.target.checked)}
              />
              自動参照
              {doc.doc_status !== "canonical" &&
                "：正本にするとプロジェクト AI の自動参照に指定できます"}
            </label>
          )}
          {desired !== null && `（保存済み：${aiReferenceOn ? "ON" : "OFF"}）`}
        </p>
      )}
    </>
  );
  return (
    <div>
      {!readonly && doc.doc_status !== "archived" && (
        <>
          {(doc.doc_status === "draft" ||
            doc.doc_status === "minutes" ||
            (doc.doc_status === "proposal" && !doc.base_document_id)) && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => D({ action: "promote", snapshot: doc })}
            >
              正本にする
            </button>
          )}{" "}
          <button
            type="button"
            disabled={disabled}
            onClick={() => D({ action: "archive", snapshot: doc })}
          >
            アーカイブする
          </button>
        </>
      )}
      {headerSlot ? createPortal(toggles, headerSlot) : headerSlot === undefined ? toggles : null}
      <p role="status">
        {message}{" "}
        {unknown && (
          <button type="button" onClick={() => void sync()}>
            最新の状態を確認
          </button>
        )}
      </p>
      {dialog && !readonly && (
        <Dialog
          title={dialog.action === "archive" ? "アーカイブの確認" : "正本化の確認"}
          close={() => D(null)}
        >
          <p>
            『{dialog.snapshot.title}』
            {dialog.action === "archive"
              ? "をアーカイブします。通常一覧・新規リンク候補・AI の自動参照から除外されます。Phase 1 では復元できません。"
              : "を正本にします。作成者情報は変更されません。自動参照の指定は OFF のまま開始されます。"}
            {dialog.action === "archive" &&
              !!dialog.snapshot.is_pinned_context &&
              "現在の自動参照の指定も OFF になります。"}
          </p>
          <button type="button" onClick={() => D(null)}>
            キャンセル
          </button>{" "}
          <button type="button" onClick={() => void submit(dialog.action, dialog.snapshot)}>
            確定する
          </button>
        </Dialog>
      )}
    </div>
  );
}
