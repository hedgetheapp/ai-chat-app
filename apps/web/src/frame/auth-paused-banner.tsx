import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import {
  type OutboxPendingViewState,
  useOutboxPendingCount,
  useOutboxSnapshot,
} from "./outbox-context";
import { useUnsavedChanges } from "./unsaved-changes-context";

export const UNSAVED_RELOGIN_CONFIRM_MESSAGE =
  "未保存の入力・編集内容はログイン画面への移動で失われます（送信箱に保存済みのメッセージは保持されます）。再ログインへ進みますか？";

export interface AuthPausedBannerMessage {
  readonly text: string;
  readonly showOutboxLink: boolean;
  readonly detail?: string;
}

/**
 * P4-2 認証停止帯の 3 形の文言を返す（設計判断 6・仕上げ §1）。
 */
export function getAuthPausedBannerMessage(
  pendingCount: OutboxPendingViewState,
): AuthPausedBannerMessage {
  if (pendingCount.status === "ready" && pendingCount.state.available) {
    if (pendingCount.state.count > 0) {
      return {
        text: `認証が期限切れのため送信を停止しています（未達 ${pendingCount.state.count}件）`,
<<<<<<< HEAD
        detail: "送信箱の未達は保持されています。再ログインすると投入順で自動再開します。",
=======
>>>>>>> task/gemini-align-g8-settings-outbox
        showOutboxLink: true,
      };
    }
    return {
      text: "認証が期限切れのため送信を停止しています（未達 0件）",
<<<<<<< HEAD
      detail: "再ログインすると最新の状態へ復帰します。",
=======
>>>>>>> task/gemini-align-g8-settings-outbox
      showOutboxLink: false,
    };
  }

  return {
<<<<<<< HEAD
    text: `認証が期限切れのため送信を停止しています（未達 ${pendingCount.status === "loading" ? "確認中" : "取得不可"}）`,
=======
    text: "認証が期限切れのため送信を停止しています（未達件数：取得不可）",
>>>>>>> task/gemini-align-g8-settings-outbox
    showOutboxLink: false,
  };
}

function sanitizeRelativeRedirect(path: string): string {
  if (path.startsWith("/") && !path.startsWith("//")) {
    return path;
  }
  return "/";
}

/**
 * P4-2 認証停止帯（C1 上部バー直下に常設）。
 * snapshot.meta.auth_paused === true の間のみ表示する（403/5xx では出さない）。
 */
export function AuthPausedBanner() {
  const snapshot = useOutboxSnapshot();
  const pendingCount = useOutboxPendingCount();
  const { hasUnsavedChanges } = useUnsavedChanges();
  const navigate = useNavigate();
  const currentHref = useRouterState({
    select: (s) => `${s.location.pathname}${s.location.searchStr}`,
  });

  const [confirmOpen, setConfirmOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const isAuthPaused = snapshot.meta?.auth_paused === true;

  useEffect(() => {
    if (!isAuthPaused) {
      setConfirmOpen(false);
    }
  }, [isAuthPaused]);

  useModalDialog({
    open: confirmOpen && isAuthPaused,
    containerRef: dialogRef,
    onClose: () => setConfirmOpen(false),
  });

  if (!isAuthPaused) {
    return null;
  }

  const message = getAuthPausedBannerMessage(pendingCount);

  const navigateToLogin = () => {
    const redirect = sanitizeRelativeRedirect(currentHref);
    void navigate({
      to: "/login",
      search: { redirect },
    });
  };

  const handleReloginClick = () => {
    if (hasUnsavedChanges) {
      setConfirmOpen(true);
      return;
    }
    navigateToLogin();
  };

  return (
    <>
      <StatusBanner
        role="alert"
        data-testid="auth-paused-banner"
        className="border-x-0 border-t-0 bg-[var(--color-member-amber-soft)]"
        actions={
          <>
            <Button variant="default" size="sm" onClick={handleReloginClick}>
              再ログイン
            </Button>
            {message.showOutboxLink ? (
              <Button variant="outline" size="sm" asChild>
                <Link to="/outbox">送信箱を開く</Link>
              </Button>
            ) : null}
          </>
        }
      >
        <p className="text-foreground">{message.text}</p>
        {message.detail && <p className="text-muted-foreground text-xs">{message.detail}</p>}
      </StatusBanner>

      {confirmOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4"
          role="presentation"
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="unsaved-relogin-title"
            data-testid="unsaved-relogin-dialog"
            className="w-full max-w-[var(--settings-dialog-max-width)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-5 text-foreground shadow-md"
          >
            <h2 id="unsaved-relogin-title" className="text-base font-semibold text-foreground">
              再ログインの確認
            </h2>
            <p className="mt-2 text-sm text-foreground">{UNSAVED_RELOGIN_CONFIRM_MESSAGE}</p>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmOpen(false)}>
                キャンセル
              </Button>
              <Button
                variant="default"
                size="sm"
                onClick={() => {
                  setConfirmOpen(false);
                  navigateToLogin();
                }}
              >
                再ログインへ進む
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
