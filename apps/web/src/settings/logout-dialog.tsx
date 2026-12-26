import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { useOutboxEngine, useOutboxPendingCount, useWebSyncClient } from "../frame";

/**
 * 設定シェル末尾のログアウトボタン＋確認ダイアログ（T-21 設計判断 8・設定 §1）。
 * - 未達件数が ready かつ 1 件以上のときのみ件数＋警告文を併記
 * - 確定で POST /api/auth/sign-out → 成功後 disconnect()・ダイアログ閉鎖・/login 遷移（notifyLogout() は待機しない）
 * - 失敗時はダイアログ内にエラーを表示して留まる
 */
export function LogoutSection() {
  const navigate = useNavigate();
  const outboxEngine = useOutboxEngine();
  const pendingCount = useOutboxPendingCount();
  const webSyncClient = useWebSyncClient();

  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const signedOutRef = useRef(false);

  const effectiveOpen = open && !signedOut;

  useEffect(() => {
    if (!effectiveOpen) {
      setSubmitting(false);
      setErrorMessage(null);
    }
  }, [effectiveOpen]);

  useModalDialog({
    open: effectiveOpen,
    containerRef: dialogRef,
    onClose: () => {
      if (!submitting) {
        setOpen(false);
      }
    },
  });

  const pendingWarningCount =
    !signedOut &&
    pendingCount.status === "ready" &&
    pendingCount.state.available &&
    pendingCount.state.count > 0
      ? pendingCount.state.count
      : null;

  const handleConfirmLogout = async () => {
    if (submitting || signedOutRef.current || signedOut) return;
    setSubmitting(true);
    setErrorMessage(null);

    let signOutSucceeded = false;
    try {
      const response = await fetch("/api/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({}),
      });

      // 成功条件は 200 のみ（I-6 と同方針）
      if (response.status !== 200) {
        setErrorMessage("ログアウトに失敗しました。時間をおいて再度お試しください");
        setSubmitting(false);
        return;
      }
      signOutSucceeded = true;
    } catch {
      setErrorMessage("ネットワークに接続できません。通信状況を確認して再度お試しください");
      setSubmitting(false);
      return;
    }

    if (signOutSucceeded) {
      // サインアウト確定後はこのマウント中ずっと旧データを再表示しない。
      signedOutRef.current = true;
      setSignedOut(true);
      // ログアウト後はリアルタイム購読の接続を残さない（通知の完了を待たず即座に切る）。
      webSyncClient.disconnect();
      setOpen(false);
      void navigate({ to: "/login" });
      // 送信箱への通知の失敗と認証（サインアウト）の失敗は分ける（C-1）。
      // サインアウトは確定済みなので、通知の完了を待たず・失敗しても保護画面に残さず遷移する
      // （通知自体はエンジン側の契約でも例外を投げず boolean を返すが、
      // 画面側でも分離しておく）
      try {
        void Promise.resolve(outboxEngine.notifyLogout()).catch(() => {
          // 通知失敗はログアウト結果に影響しない
        });
      } catch {
        // 通知失敗はログアウト結果に影響しない
      }
    }
  };

  return (
    <div data-testid="settings-logout-section" className="mt-8 border-t border-border pt-6">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">この端末のセッションを終了します。</p>
        <Button
          variant="outline"
          size="sm"
          data-testid="logout-trigger-button"
          className="min-h-[var(--size-touch-target-min)]"
          disabled={signedOut}
          onClick={() => {
            if (signedOutRef.current || signedOut) return;
            setOpen(true);
          }}
        >
          ログアウト
        </Button>
      </div>

      {effectiveOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4"
          role="presentation"
          data-testid="logout-confirm-overlay"
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="logout-confirm-title"
            data-testid="logout-confirm-dialog"
            className="w-full max-w-[var(--settings-dialog-max-width)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-5 text-foreground shadow-md"
          >
            <h2 id="logout-confirm-title" className="text-base font-semibold text-foreground">
              ログアウトの確認
            </h2>
            <p className="mt-2 text-sm text-foreground">ログアウトしてログイン画面へ戻りますか？</p>
            {pendingWarningCount !== null ? (
              <p
                data-testid="logout-pending-warning"
                className="mt-2 rounded-[var(--radius-md)] border border-border-strong bg-background px-3 py-2 text-sm text-[var(--color-state-awaiting-foreground)]"
              >
                未達のメッセージが {pendingWarningCount}{" "}
                件あります。ログアウトすると未達メッセージの再送が停止します
              </p>
            ) : null}
            {errorMessage ? (
              <p
                role="alert"
                data-testid="logout-error"
                className="mt-2 text-sm text-[var(--color-state-failed-foreground)]"
              >
                {errorMessage}
              </p>
            ) : null}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                disabled={submitting}
                onClick={() => setOpen(false)}
              >
                キャンセル
              </Button>
              <Button
                variant="default"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                disabled={submitting}
                data-testid="logout-confirm-button"
                onClick={() => void handleConfirmLogout()}
              >
                {submitting ? "ログアウト中…" : "ログアウトする"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
