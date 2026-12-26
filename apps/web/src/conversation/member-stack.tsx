import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { MemberIcon } from "../components/member/member-icon";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import type { ConversationMember } from "./types";

const mobileQuery = "(max-width: 959px)";

function readMobile() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(mobileQuery).matches
  );
}

function subscribeMobile(notify: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(mobileQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

const desktopSnapshot = () => false;

function publicName(member: ConversationMember) {
  return typeof member.name === "string" && member.name.trim().length > 0
    ? member.name
    : "名称未確認";
}

/**
 * UI専用の候補。既存ConversationMemberの公開名・アイコン設定・役割を使う。
 * 状態（稼働中など）はこの部品の供給範囲外のため推定して表示しない。
 */
export function MemberStack({
  members,
  onCompose,
}: {
  members: readonly ConversationMember[];
  onCompose: () => void;
}) {
  const [open, setOpen] = useState(false);
  const mobile = useSyncExternalStore(subscribeMobile, readMobile, desktopSnapshot);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);
  const visibleOpen = open;
  useModalDialog({
    open: visibleOpen && mobile,
    containerRef: panel,
    onClose: close,
  });
  useEffect(() => {
    if (!visibleOpen) return;
    // 非モーダル側のフォーカス・外側押下・Esc。モバイルは既存のモーダル部品も使う。
    if (!mobile) panel.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (trigger.current?.contains(event.target) || panel.current?.contains(event.target)) return;
      close();
    };
    const onEscapeKey = (event: KeyboardEvent) => {
      if (!mobile && event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onEscapeKey);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onEscapeKey);
    };
  }, [visibleOpen, mobile, close]);

  const overflow = members.length >= 4;
  const width = members.length <= 1 ? 22 : members.length === 2 ? 36 : 50;
  const avatarSize = overflow ? 20 : 22;
  const step = overflow ? 9 : 14;
  const panelTitle = members.length > 0 ? `参加メンバー（${members.length}人）` : "参加メンバー";

  const memberPanel = (
    <div
      id={panelId}
      ref={panel}
      role="dialog"
      aria-modal={mobile || undefined}
      aria-label={panelTitle}
      tabIndex={-1}
      className={
        mobile
          ? "max-h-[80dvh] w-full overflow-y-auto rounded-t-[16px] bg-background p-3 shadow-xl"
          : "absolute right-0 top-full z-30 mt-2 max-h-[70vh] w-[min(20rem,calc(100vw-24px))] overflow-y-auto rounded-[12px] border border-border bg-background p-3 shadow-md"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <strong className="text-sm">{panelTitle}</strong>
        <button type="button" className="min-h-11 px-3" onClick={close}>
          閉じる
        </button>
      </div>
      {members.length === 0 ? (
        <p className="m-0 py-2 text-xs text-muted-foreground">表示できる参加メンバーがありません</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {members.map((member) => {
            const name = publicName(member);
            const role =
              typeof member.role_title === "string" && member.role_title.trim().length > 0
                ? member.role_title
                : "未確認";
            return (
              <li key={member.id} className="flex min-w-0 items-center gap-2 py-1.5">
                <MemberIcon iconPresetId={member.icon_preset_id} name={name} size="sm" />
                <div className="min-w-0 text-sm">
                  <strong className="[overflow-wrap:anywhere]">{name}</strong>
                  <div className="text-xs text-muted-foreground">役割：{role}</div>
                  <div className="text-xs text-muted-foreground">状態：未確認</div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        className="min-h-11 w-full rounded-[10px] text-sm text-accent"
        onClick={() => {
          close();
          onCompose();
        }}
      >
        編成する
      </button>
    </div>
  );

  return (
    <div className="relative flex shrink-0 items-center">
      <button
        ref={trigger}
        type="button"
        aria-label="参加メンバー"
        title="参加メンバー"
        aria-haspopup="dialog"
        aria-expanded={visibleOpen}
        aria-controls={visibleOpen ? panelId : undefined}
        data-testid="project-member-stack"
        style={{
          width,
          minWidth: width,
          flexShrink: 0,
          height: 44,
          border: 0,
          padding: 0,
          background: "transparent",
          display: "inline-flex",
          alignItems: "center",
        }}
        onClick={() => (visibleOpen ? close() : setOpen(true))}
      >
        <span aria-hidden="true" style={{ position: "relative", width, height: 22 }}>
          {members.length === 0 ? (
            <span className="box-border grid size-[22px] place-items-center rounded-full border border-dashed border-subtle-foreground text-xs leading-none text-muted-foreground">
              ＋
            </span>
          ) : (
            <>
              {members.slice(0, 3).map((member, index) => (
                <span
                  key={member.id}
                  className="grid place-items-center overflow-hidden rounded-full bg-background [&>*]:size-full"
                  style={{
                    width: avatarSize,
                    height: avatarSize,
                    left: index * step,
                    top: (22 - avatarSize) / 2,
                    position: "absolute",
                  }}
                >
                  <MemberIcon
                    iconPresetId={member.icon_preset_id}
                    name={publicName(member)}
                    size="sm"
                  />
                </span>
              ))}
              {overflow && (
                <span
                  style={{
                    position: "absolute",
                    left: 38,
                    width: 12,
                    top: 0,
                    height: 22,
                    display: "grid",
                    placeItems: "center",
                    color: "#9AA0A6",
                    fontSize: 10,
                    letterSpacing: "-0.7px",
                    whiteSpace: "nowrap",
                    border: 0,
                  }}
                >
                  ...
                </span>
              )}
            </>
          )}
        </span>
      </button>
      {visibleOpen &&
        (mobile ? (
          <div className="fixed inset-0 z-50 flex items-end bg-black/20">{memberPanel}</div>
        ) : (
          memberPanel
        ))}
    </div>
  );
}
