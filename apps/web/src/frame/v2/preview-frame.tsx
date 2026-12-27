import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { memberThemeColor } from "../../components/member/member-theme-color";
import { APP_DISPLAY_NAME } from "../display-name";
import { clamp, layout, loadPanes, type Side, savePanes } from "./panes";
import { Splitter } from "./splitter";
import {
  fixture,
  Notices,
  PendingButton,
  type PreviewStatus,
  type Scenario,
  scenarios,
} from "./status";
import "./preview.css";

const tabs = ["チャット", "タスク", "ボード", "ノート"] as const;
type Tab = (typeof tabs)[number];
type Child =
  | "全スレッド"
  | "プロジェクト一覧・作成"
  | "設定"
  | "送信箱"
  | "ノート本文"
  | "稼働状態"
  | "再ログイン";
type Overlay = { kind: "menu" } | { kind: "detail"; id: 1 | 2 } | null;
type FocusOrigin = { element: HTMLElement | null; fallback: string };
const queueFocus = (fn: () => void) =>
  typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 0);
function focused(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}
function restore(origin: FocusOrigin) {
  queueFocus(() => {
    const node = origin.element;
    if (node?.isConnected && node.getClientRects().length) node.focus();
    else (document.getElementById(origin.fallback) ?? document.getElementById("c1-title"))?.focus();
  });
}
function Modal({
  children,
  label,
  drawer,
  onClose,
}: {
  children: ReactNode;
  label: string;
  drawer?: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d || d.open) return;
    d.showModal(); // only focus inside the dialog after it becomes modal
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (d.open) d.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={"c1-modal " + (drawer ? "c1-drawer" : "c1-detail")}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2>{label}</h2>
        <button type="button" ref={closeRef} aria-label={label + "を閉じる"} onClick={onClose}>
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}
export function PreviewFrame({
  source,
  retrySource,
}: {
  source?: PreviewStatus;
  retrySource?: () => void;
} = {}) {
  const outer = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() => {
    const w = typeof window === "undefined" ? 960 : window.innerWidth;
    return { viewport: w, area: w };
  });
  useLayoutEffect(() => {
    const read = () => {
      const viewport = window.innerWidth,
        area = outer.current?.clientWidth || viewport;
      setSize((prev) =>
        prev.viewport === viewport && prev.area === area ? prev : { viewport, area },
      );
    };
    read();
    window.addEventListener("resize", read);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : undefined;
    if (outer.current) ro?.observe(outer.current);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);
  const [prefs, setPrefs] = useState(() => loadPanes());
  const current = useRef(prefs);
  const [drag, setDrag] = useState<{ side: Side; value: number } | null>(null);
  const view = layout(
    size.viewport,
    drag ? { ...prefs, [drag.side]: { ...prefs[drag.side], width: drag.value } } : prefs,
    size.area,
  );
  const update = (s: Side, change: { open?: boolean; width?: number }) => {
    const next = { ...current.current, [s]: { ...current.current[s], ...change } };
    current.current = next;
    setPrefs(next);
    savePanes(next);
  };
  const [tab, setTab] = useState<Tab>("チャット"),
    [child, setChild] = useState<Child | null>(null);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [draft, setDraft] = useState(""),
    [mode, setMode] = useState<"自宅" | "会社">("自宅");
  const [scenario, setScenario] = useState<Scenario | "source">("source");
  const [paused, setPaused] = useState(false),
    [hasPending, setHasPending] = useState(false);
  const [rightView, setRightView] = useState<"既定" | "スレッド" | "一覧" | "ボード">("既定");
  const base = scenario === "source" ? (source ?? fixture("healthy")) : fixture(scenario);
  const status: PreviewStatus =
    paused || hasPending
      ? {
          ...base,
          paused: base.paused || paused,
          count: Math.max(base.count ?? 0, paused ? 2 : 1),
          pending: {
            status: "ready",
            state: { available: true, count: Math.max(base.count ?? 0, paused ? 2 : 1) },
          },
        }
      : base;
  const childOrigin = useRef<FocusOrigin>({ element: null, fallback: "c1-title" });
  const modalOrigin = useRef<FocusOrigin>({ element: null, fallback: "c1-title" });
  const [childTrail, setChildTrail] = useState<Child[]>([]);
  const go = (name: Child) => {
    if (name === child) {
      setOverlay(null);
      return;
    }
    if (!child) {
      childOrigin.current =
        overlay?.kind === "menu"
          ? modalOrigin.current
          : { element: focused(), fallback: "c1-title" };
      setChildTrail([]);
    } else setChildTrail((prev) => [...prev, child]);
    setChild(name);
    setOverlay(null);
    queueFocus(() => document.getElementById("c1-title")?.focus());
  };
  const back = () => {
    const previous = childTrail[childTrail.length - 1];
    if (previous) {
      setChildTrail((prev) => prev.slice(0, -1));
      setChild(previous);
      queueFocus(() => document.getElementById("c1-title")?.focus());
    } else {
      setChild(null);
      restore(childOrigin.current);
    }
  };
  const top = (next: Tab) => {
    setChild(null);
    setChildTrail([]);
    setTab(next);
    setRightView("既定");
    setOverlay(null);
    queueFocus(() => document.getElementById("c1-title")?.focus());
  };
  const show = (next: NonNullable<Overlay>) => {
    if (!overlay) modalOrigin.current = { element: focused(), fallback: "c1-title" };
    setOverlay(next);
  };
  const close = () => {
    setOverlay(null);
    restore(modalOrigin.current);
  };
  useEffect(() => {
    if (!view.desktop) setDrag(null);
  }, [view.desktop]);
  useEffect(() => {
    if (view.desktop && overlay?.kind === "menu") {
      setOverlay(null);
      restore(modalOrigin.current);
    }
  }, [view.desktop, overlay]);
  const toggle = (side: Side, opening: boolean) => {
    update(side, { open: opening });
    queueFocus(() =>
      (
        document.getElementById("c1-" + side + (opening ? "-close" : "-open")) ??
        document.getElementById("c1-title")
      )?.focus(),
    );
  };
  const paneButton = (s: Side, opening: boolean) => (
    <button
      type="button"
      id={"c1-" + s + (opening ? "-open" : "-close")}
      className="c1-toggle"
      aria-label={(s === "left" ? "左" : "右") + "ペインを" + (opening ? "再表示" : "閉じる")}
      aria-expanded={!opening}
      aria-controls={"c1-" + s}
      onClick={() => toggle(s, opening)}
    >
      <span aria-hidden="true">{s === "left" ? "◧" : "◨"}</span>
    </button>
  );
  const seam = (s: Side) => (
    <Splitter
      side={s}
      width={view[s]}
      preview={(v) => setDrag(v === null ? null : { side: s, value: v })}
      commit={(v) => update(s, { width: clamp(v, s) })}
    />
  );
  const presence =
    status.runnerLabel ??
    (status.vmOffline ? "VMオフライン" : status.cold ? "状態未取得" : "オンライン");
  const nav = (mobile: boolean) => (
    <nav aria-label={mobile ? "ドロワーメニュー" : "左ナビ"} className="c1-list">
      <button type="button" onClick={() => top("チャット")}>
        メイン会話
      </button>
      <button type="button" onClick={() => go("全スレッド")}>
        全スレッド <small>{status.cold ? "未取得" : "要対応 2"}</small>
      </button>
      {!mobile && (
        <button type="button" onClick={() => top("タスク")}>
          今日のタスク
        </button>
      )}
      <button type="button" onClick={() => go("プロジェクト一覧・作成")}>
        プロジェクト一覧・作成 <small>{status.cold ? "未取得" : "要対応 1"}</small>
      </button>
      <button type="button" onClick={() => go("設定")}>
        設定（AI接続・メンバー名鑑）
      </button>
      {mobile && (
        <>
          <button type="button" onClick={() => go("送信箱")}>
            送信箱
          </button>
          <button type="button" onClick={() => setMode(mode === "自宅" ? "会社" : "自宅")}>
            利用モード：{mode}（切替）
          </button>
        </>
      )}
    </nav>
  );
  const level = (
    <button type="button" className="c1-level" onClick={() => go("稼働状態")}>
      指揮官 Lv.3 · VM {presence}
    </button>
  );
  const tabNav = (bottom: boolean) => (
    <nav
      aria-label={bottom ? "下部ナビ" : "ビュー切替"}
      className={bottom ? "c1-bottom" : "c1-tabs"}
    >
      {tabs.map((t, i) => (
        <button
          type="button"
          key={t}
          aria-current={!child && t === tab ? "page" : undefined}
          onClick={() => top(t)}
        >
          {bottom && <span aria-hidden="true">{["◌", "✓", "▦", "▤"][i]}</span>}
          {t}
        </button>
      ))}
    </nav>
  );
  const rightText =
    rightView !== "既定"
      ? rightView
      : child === "ノート本文"
        ? "AI改訂案・紐づくタスク"
        : !child && tab === "チャット"
          ? "全プロジェクト サマリ"
          : "スレッド一覧";
  // This preview keeps the full-hide / header-reopen contract rather than a mini rail.
  const leftExpanded = view.left > 0 && !view.leftRail;
  const sample = (
    <section className="c1-card">
      <h2>全プロジェクト サマリ</h2>
      <button type="button" onClick={() => go("プロジェクト一覧・作成")}>
        {status.cold ? "対象は未取得" : "開発室 · 要対応 1件"}
      </button>
    </section>
  );
  return (
    <div
      className="c1"
      ref={outer}
      data-testid="ui-v2-frame"
      data-desktop={view.desktop}
      style={
        view.desktop
          ? {
              gridTemplateColumns: [
                ...(leftExpanded ? [view.left + "px", "10px"] : []),
                "minmax(0,1fr)",
                ...(view.right ? ["10px", view.right + "px"] : []),
              ].join(" "),
            }
          : undefined
      }
    >
      {leftExpanded && (
        <>
          <aside id="c1-left" className="c1-panel c1-side">
            <header>
              <strong>{APP_DISPLAY_NAME}</strong>
              {paneButton("left", false)}
            </header>
            {nav(false)}
            {level}
          </aside>
          {seam("left")}
        </>
      )}
      <main className="c1-panel c1-center">
        <header className="c1-bar">
          {!view.desktop ? (
            child ? (
              <button type="button" aria-label="前の画面に戻る" onClick={back}>
                ←
              </button>
            ) : (
              <button
                type="button"
                id="c1-menu"
                aria-label="メニューを開く"
                onClick={() => show({ kind: "menu" })}
              >
                ☰
              </button>
            )
          ) : (
            !leftExpanded && paneButton("left", true)
          )}
          {view.desktop && child && (
            <button type="button" aria-label="前の画面に戻る" onClick={back}>
              ←
            </button>
          )}
          <h1 id="c1-title" tabIndex={-1}>
            {child ?? (tab === "チャット" ? "メイン会話" : tab)}
          </h1>
          <button
            type="button"
            className="c1-presence"
            data-state={
              status.vmOffline
                ? "offline"
                : status.cold || (status.runnerLabel && status.vmMinutes === null)
                  ? "unknown"
                  : "online"
            }
            onClick={() => go("稼働状態")}
          >
            <span aria-hidden="true">● </span>
            {presence}
          </button>
          <PendingButton model={status} open={() => go("送信箱")} />
          {view.desktop && !view.right && paneButton("right", true)}
        </header>
        <div className="c1-scroll">
          <Notices
            model={status}
            retry={() => {
              if (scenario === "source" && retrySource) retrySource();
              else setScenario("healthy");
            }}
            login={() => go("再ログイン")}
            settings={() => go("設定")}
          />
          <section className={"c1-content " + (tab === "ノート" ? "c1-doc" : "")}>
            {view.desktop && !child && tabNav(false)}
            {child ? (
              <>
                <p className="c1-eyebrow">合成データ · 子面</p>
                {child === "設定" ? (
                  <>
                    <p>AI接続とメンバー名鑑の入口です。</p>
                    <button type="button" onClick={() => go("送信箱")}>
                      送信箱を開く
                    </button>
                  </>
                ) : child === "稼働状態" ? (
                  <p>
                    {status.cold
                      ? "最終応答：未取得"
                      : "最終応答 " +
                        (status.vmMinutes === null
                          ? "不明"
                          : status.vmMinutes + "分前（合成）")}{" "}
                    · {presence}
                  </p>
                ) : child === "再ログイン" ? (
                  <p>プレビューの再ログイン入口です。実際の認証・再送は行いません。</p>
                ) : child === "送信箱" ? (
                  <p>合成の未達：{status.count === null ? "確認中" : status.count + "件"}</p>
                ) : child === "ノート本文" ? (
                  <p>議事メモ：公開前に表示幅を確認する。</p>
                ) : (
                  <button type="button" onClick={() => show({ kind: "detail", id: 1 })}>
                    項目の詳細を開く
                  </button>
                )}
              </>
            ) : (
              <>
                <p className="c1-eyebrow">開発室 · 合成データ</p>
                {!view.desktop && tab === "チャット" && sample}
                {status.cold ? (
                  <p>一覧はまだ取得できていません。</p>
                ) : (
                  <div className="c1-card">
                    <strong style={{ color: "var(--color-member-" + memberThemeColor("A") + ")" }}>
                      Astra
                    </strong>
                    <p>
                      {tab === "チャット"
                        ? "明日のレビュー項目を整理しました。"
                        : tab === "タスク"
                          ? "今日の確認：モバイル表示"
                          : tab === "ボード"
                            ? "レビュー待ち：共通フレーム"
                            : "議事メモ：表示方針"}
                    </p>
                    <button type="button" onClick={() => show({ kind: "detail", id: 1 })}>
                      詳細 1 を開く
                    </button>{" "}
                    <button type="button" onClick={() => show({ kind: "detail", id: 2 })}>
                      詳細 2 を開く
                    </button>
                  </div>
                )}
                {tab === "ノート" && (
                  <button type="button" onClick={() => go("ノート本文")}>
                    ノート本文を開く
                  </button>
                )}
                {tab === "チャット" && (
                  <>
                    <button type="button" onClick={() => go("全スレッド")}>
                      全スレッドを見る
                    </button>
                    <label>
                      下書き（送信しません）
                      <textarea value={draft} onChange={(e) => setDraft(e.target.value)} />
                    </label>
                  </>
                )}
              </>
            )}
            <details className="c1-fixture">
              <summary>表示確認用の合成状態</summary>
              <label>
                シナリオ{" "}
                <select
                  value={scenario}
                  onChange={(e) => setScenario(e.target.value as Scenario | "source")}
                >
                  <option value="source">供給元の状態</option>
                  {Object.entries(scenarios).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={paused}
                  onChange={(e) => setPaused(e.target.checked)}
                />{" "}
                認証停止も重ねる
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={hasPending}
                  onChange={(e) => setHasPending(e.target.checked)}
                />{" "}
                未達あり
              </label>
              <a href="/">通常画面に戻る</a>
            </details>
          </section>
        </div>
        {!view.desktop && !child && !overlay && tabNav(true)}
      </main>
      {view.right > 0 && (
        <>
          {seam("right")}
          <aside id="c1-right" className="c1-panel c1-side">
            <header>
              <strong>コンパニオン</strong>
              {paneButton("right", false)}
            </header>
            <nav className="c1-tabs" aria-label="右面の切替">
              {(["既定", "スレッド", "一覧", "ボード"] as const).map((v) => (
                <button
                  type="button"
                  key={v}
                  aria-pressed={rightView === v}
                  onClick={() => setRightView(v)}
                >
                  {v}
                </button>
              ))}
            </nav>
            {rightText === "全プロジェクト サマリ" ? (
              sample
            ) : (
              <section className="c1-card">
                <h2>{rightText}</h2>
                <p>開発室の合成表示です。</p>
              </section>
            )}
          </aside>
        </>
      )}
      {overlay?.kind === "menu" && (
        <Modal label="メニュー" drawer onClose={close}>
          {nav(true)}
          {level}
        </Modal>
      )}
      {overlay?.kind === "detail" && (
        <Modal label="項目の詳細" onClose={close}>
          <p>
            詳細 {overlay.id}：{overlay.id === 1 ? "モバイル表示の確認" : "レビュー項目の整理"}
          </p>
          <button
            type="button"
            onClick={() => show({ kind: "detail", id: overlay.id === 1 ? 2 : 1 })}
          >
            別の詳細に切り替える
          </button>
        </Modal>
      )}
    </div>
  );
}
