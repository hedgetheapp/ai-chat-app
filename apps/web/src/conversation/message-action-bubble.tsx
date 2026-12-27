import { Copy, MessageSquareText, Reply, TextSelect } from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";

type Actions = {
  readonly text: string;
  readonly copy: () => void;
  readonly quote?: () => void;
  readonly thread?: () => void;
  readonly retry?: () => void;
  readonly id: string;
  readonly mobile: boolean;
  readonly enabled: boolean;
  readonly children: ReactNode;
};

const controls =
  'a,button,input,textarea,select,label,summary,[role="button"],[contenteditable="true"],[data-proposal-id],[data-cv-proposal],[data-cv-thread],.cv-replies,[data-cv-unitb-preview]';
type Point = { x: number; y: number };

export function MessageActionBubble({
  text,
  copy,
  quote,
  thread,
  retry,
  id,
  mobile,
  enabled,
  children,
}: Actions) {
  const [point, open] = useState<Point | null>(null);
  const [selecting, select] = useState(false);
  const [closing, closeAnim] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const bubble = useRef<HTMLElement>(null);
  const gesture = useRef<(Point & { pointer: number; fired: boolean }) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function stopTimer() {
    clearTimeout(timer.current);
    timer.current = undefined;
  }
  function resetGesture() {
    stopTimer();
    gesture.current = null;
  }
  function finish() {
    clearTimeout(exitTimer.current);
    dialog.current?.close();
    open(null);
    select(false);
    closeAnim(false);
  }
  function dismiss() {
    if (closing) return;
    closeAnim(true);
    exitTimer.current = setTimeout(finish, 100);
  }
  function show(p: Point) {
    resetGesture();
    if (!enabled || point) return;
    // Native dialog restores focus to the invoking bubble on close.
    bubble.current?.focus({ preventScroll: true });
    closeAnim(false);
    select(false);
    open(p);
  }
  useEffect(() => {
    if (!point || !enabled) return;
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    if (!mobile) {
      const rect = node.getBoundingClientRect();
      node.style.left = Math.max(0, Math.min(point.x, window.innerWidth - rect.width)) + "px";
      node.style.top = Math.max(0, Math.min(point.y, window.innerHeight - rect.height)) + "px";
    }
    return () => {
      if (node.open) node.close();
    };
  }, [point, mobile, enabled]);
  useEffect(() => {
    if (selecting) dialog.current?.querySelector<HTMLElement>(".cv-select-text")?.focus();
  }, [selecting]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 画面モード・操作可否・発言IDの変更自体がタイマー破棄とダイアログ解除の契機。
  useEffect(() => {
    // Invalidate pending gestures/dialog when viewport mode or availability changes.
    open(null);
    select(false);
    closeAnim(false);
    return () => {
      clearTimeout(timer.current);
      clearTimeout(exitTimer.current);
      gesture.current = null;
    };
  }, [mobile, enabled, id]);
  function down(e: ReactPointerEvent<HTMLElement>) {
    resetGesture();
    if (
      !mobile ||
      !e.isPrimary ||
      e.pointerType !== "touch" ||
      e.button !== 0 ||
      !(e.target instanceof Element) ||
      e.target.closest(controls)
    )
      return;
    const g = { x: e.clientX, y: e.clientY, pointer: e.pointerId, fired: false };
    gesture.current = g;
    timer.current = setTimeout(() => {
      if (gesture.current !== g) return;
      g.fired = true;
      navigator.vibrate?.(10);
      show(g);
    }, 300);
  }
  function move(e: ReactPointerEvent<HTMLElement>) {
    const g = gesture.current;
    if (!g || g.pointer !== e.pointerId) return;
    if (Math.abs(e.clientY - g.y) > 12) resetGesture();
    else if (Math.abs(e.clientX - g.x) > 8) stopTimer();
  }
  function up(e: ReactPointerEvent<HTMLElement>) {
    const g = gesture.current;
    resetGesture();
    if (
      g &&
      !g.fired &&
      e.pointerId === g.pointer &&
      e.clientX - g.x >= 48 &&
      Math.abs(e.clientY - g.y) <= 12
    )
      quote?.();
  }
  if (!enabled)
    return (
      <div className="cv-bubble" data-cv-bubble="">
        {children}
      </div>
    );
  const glyph = { size: 17, strokeWidth: 1.75, "aria-hidden": true } as const;
  return (
    <>
      <article
        ref={bubble}
        className="cv-bubble"
        data-cv-bubble=""
        data-unitb-mobile={mobile || undefined}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 子の操作とは別に、発言自体にTabで移動しShift+F10で操作を開く。
        tabIndex={0}
        aria-haspopup="dialog"
        aria-label="発言（操作は Shift+F10）"
        onContextMenu={(e) => {
          if (!(e.target instanceof Element) || e.target.closest(controls)) return;
          e.preventDefault();
          if (!mobile) show({ x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e) => {
          if (
            e.target !== e.currentTarget ||
            !(e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
          )
            return;
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          show({ x: r.left, y: r.bottom });
        }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={resetGesture}
        onPointerLeave={resetGesture}
      >
        {children}
      </article>
      {point && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: 背景座標のクリックだけを扱う。キーで閉じる処理はネイティブdialogのcancelが担う。
        <dialog
          ref={dialog}
          aria-label={selecting ? "テキストを選択" : "メッセージの操作"}
          data-unitb-dialog=""
          data-mobile={mobile || undefined}
          data-closing={closing || undefined}
          data-testid={mobile ? "message-menu-sheet-" + id : "message-context-" + id}
          onCancel={(e) => {
            e.preventDefault();
            dismiss();
          }}
          onClick={(e) => {
            if (e.target !== e.currentTarget) return;
            const b = e.currentTarget.getBoundingClientRect();
            if (
              e.clientX < b.left ||
              e.clientX > b.right ||
              e.clientY < b.top ||
              e.clientY > b.bottom
            )
              dismiss();
          }}
        >
          {selecting ? (
            <>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: 選択用本文にフォーカスし、Tabで閉じるボタンからも戻れる順序を保つ。 */}
              <div className="cv-select-text" tabIndex={0}>
                {text}
              </div>
              <button type="button" onClick={dismiss}>
                閉じる
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={closing || !quote}
                onClick={() => {
                  finish();
                  quote?.();
                }}
              >
                <Reply {...glyph} />
                引用して返信
              </button>
              <button
                type="button"
                disabled={closing || !thread}
                onClick={() => {
                  finish();
                  thread?.();
                }}
              >
                <MessageSquareText {...glyph} />
                スレッドで話す
              </button>
              <button
                type="button"
                disabled={closing}
                data-testid={"message-copy-" + id}
                onClick={() => {
                  copy();
                  dismiss();
                }}
              >
                <Copy {...glyph} />
                全文をコピー
              </button>
              {mobile && (
                <button type="button" disabled={closing} onClick={() => select(true)}>
                  <TextSelect {...glyph} />
                  テキストを選択
                </button>
              )}
              {retry && (
                <button
                  type="button"
                  disabled={closing}
                  data-testid={"message-resend-" + id}
                  onClick={() => {
                    finish();
                    retry();
                  }}
                >
                  再送
                </button>
              )}
            </>
          )}
        </dialog>
      )}
    </>
  );
}
