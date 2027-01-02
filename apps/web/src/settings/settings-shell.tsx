import {
  Link,
  type ParsedLocation,
  useMatch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import {
  Activity,
  Bell,
  CircleUserRound,
  ContactRound,
  PlugZap,
  Send,
  Users,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { fetchConversations } from "../conversation/api";
import { useOutboxPendingCount } from "../frame";
import { fetchJson, isRecord } from "../lib/api-client";
import { sanitizeRelativeRedirect } from "../lib/redirect";
import { cn } from "../lib/utils";
import { useWindows } from "../windows";
import "./settings.css";

/** 設定のトップ（カテゴリ一覧）を表すパス。狭い画面ではこのパスのときだけ一覧を出す。 */
const SETTINGS_INDEX_PATH = "/settings";

export interface SettingsShellProps {
  readonly children: ReactNode;
  readonly testId?: string;
  readonly standalone?: boolean;
  readonly headerAction?: ReactNode;
}

const SETTINGS_CATEGORIES = [
  { to: "/settings/members", label: "メンバー", Icon: Users },
  { to: "/settings/roles", label: "役割", Icon: ContactRound },
  { to: "/settings/providers", label: "AI接続", Icon: PlugZap },
  { to: "/settings/notifications", label: "通知", Icon: Bell },
  { to: "/outbox", label: "送信箱", Icon: Send },
  { to: "/settings/account", label: "アカウント", Icon: CircleUserRound },
  { to: "/settings/account", label: "稼働情報", Icon: Activity, hash: "account-system" },
] as const;

// 「稼働情報」行は Android の設定トップ（狭幅の一覧）だけの補助入口（U-31 案1）。
// PC の設定ナビ（左カラム）には足さない。幅の判定は board-view と同じ matchMedia 形。
function desktopQuery() {
  return typeof window !== "undefined" ? window.matchMedia?.("(min-width: 960px)") : undefined;
}
function subscribeDesktop(listener: () => void) {
  const query = desktopQuery();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}
const readDesktop = () => desktopQuery()?.matches ?? true;
const readDesktopServer = () => true;

export function SettingsTabs({ beforeNavigate }: { readonly beforeNavigate?: () => boolean } = {}) {
  const desktop = useSyncExternalStore(subscribeDesktop, readDesktop, readDesktopServer);
  const categories = SETTINGS_CATEGORIES.filter((category) => !("hash" in category) || !desktop);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const locationHash = useRouterState({ select: (s) => s.location.hash.replace(/^#/, "") });
  const pendingCount = useOutboxPendingCount();
  // 未達件数が確定していて 1 件以上のときだけバッジを出す（件数は捏造しない）
  const outboxCount =
    pendingCount.status === "ready" && pendingCount.state.available && pendingCount.state.count > 0
      ? pendingCount.state.count
      : null;

  return (
    <nav
      aria-label="設定ナビゲーション"
      data-testid="settings-tabs"
      className="grid overflow-hidden rounded-[12px] border border-border bg-background min-[960px]:mt-0"
    >
      {categories.map((category) => {
        const { to, label, Icon } = category;
        const hash = "hash" in category ? category.hash : undefined;
        // 「稼働情報」行が表示対象に無い幅（PC）では、その hash の現在地は
        // 同じ pathname の「アカウント」行が引き受ける（表示対象と現在地判定の対応）。
        const isCurrent =
          (pathname === to &&
            (to !== "/settings/account" ||
              (hash ? locationHash === hash : locationHash !== "account-system" || desktop))) ||
          (to === "/settings/providers" && pathname === SETTINGS_INDEX_PATH);
        return (
          <Link
            key={label}
            to={to}
            hash={hash}
            onClick={(event) => {
              if (to !== pathname && beforeNavigate && !beforeNavigate()) event.preventDefault();
            }}
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "flex h-[48px] w-full min-w-0 items-center gap-2 px-3 text-left text-sm transition-colors",
              isCurrent
                ? "bg-surface font-semibold text-accent"
                : "font-medium text-muted-foreground hover:bg-surface hover:text-foreground",
            )}
          >
            <Icon aria-hidden="true" strokeWidth={1.75} className="size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {to === "/outbox" && outboxCount !== null ? (
              <span
                role="img"
                data-testid="settings-outbox-count"
                aria-label={`未達${outboxCount}件`}
                className="shrink-0 rounded-full bg-amber-100 px-2 text-xs font-semibold leading-5 text-amber-900"
              >
                {outboxCount}
              </span>
            ) : null}
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ›
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

// 旧シェルを外す時は、その時点の表示だけを引き継ぐ。
// React コンポーネント・購読・フォーム・ポータルを再マウントしない。
const paneMotionQuery = "(width < 960px) and (prefers-reduced-motion: no-preference)";
const activePaneSelector = '[data-settings-active="true"]';

type PaneSnapshot = {
  detail: boolean;
  ghost: HTMLDivElement;
  opacity: string;
  scroll: Array<{ node: Element; left: number; top: number }>;
};

const remountWindowMs = 500;
const leavingSettingsPane = new WeakMap<
  Document,
  { snapshot: PaneSnapshot; destination: ParsedLocation | undefined; expiresAt: number }
>();

// 退場は短時間だけの表示専用コピー。実DOMを cloneNode で無差別に複製しない。
// ID・フォームとの関連・イベント・テストID・外部リソースの読み直しを持ち込まない。
const visualHtml = new Set([
  "a",
  "abbr",
  "article",
  "aside",
  "b",
  "blockquote",
  "br",
  "button",
  "caption",
  "code",
  "col",
  "colgroup",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "input",
  "kbd",
  "label",
  "legend",
  "li",
  "main",
  "mark",
  "meter",
  "nav",
  "ol",
  "optgroup",
  "option",
  "p",
  "pre",
  "progress",
  "s",
  "section",
  "select",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "textarea",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
]);
const visualSvg = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "rect",
  "text",
  "tspan",
  "title",
]);
const visualHtmlAttributes = new Set([
  "class",
  "style",
  "dir",
  "lang",
  "hidden",
  "open",
  "disabled",
  "type",
  "placeholder",
  "rows",
  "cols",
  "size",
  "multiple",
  "colspan",
  "rowspan",
  "min",
  "max",
  "step",
  "width",
  "height",
  "aria-current",
  "aria-expanded",
  "aria-checked",
  "aria-selected",
  "aria-pressed",
  "data-state",
  "data-orientation",
]);

function isSecretField(source: HTMLInputElement | HTMLTextAreaElement) {
  const hints = [
    source.name,
    source.id,
    source.autocomplete,
    source.placeholder,
    source.getAttribute("aria-label"),
  ].join(" ");
  return /password|passphrase|secret|token|api[-_\s]?key|credential|one-time-code|パスワード|秘密|トークン|APIキー|認証情報/i.test(
    hints,
  );
}

function copyPaneVisual(source: Node, doc: Document, scroll: PaneSnapshot["scroll"]): Node | null {
  if (source.nodeType === 3) return doc.createTextNode(source.textContent ?? "");
  if (!(source instanceof Element)) return null;
  const tag = source.localName;
  // コピー元がすでに隠しているサブツリーや、別レイヤーを開く中身は複製しない。
  if (
    source.hasAttribute("hidden") ||
    source.hasAttribute("inert") ||
    source.getAttribute("role") === "dialog" ||
    (source instanceof HTMLInputElement && source.type === "hidden")
  ) {
    return null;
  }

  const computed = doc.defaultView?.getComputedStyle(source);
  if (
    computed?.display === "none" ||
    computed?.visibility === "hidden" ||
    computed?.visibility === "collapse"
  ) {
    return null;
  }
  const svg = source.namespaceURI === "http://www.w3.org/2000/svg";
  if (tag === "img" || tag === "canvas") {
    // 画像は読み込まれた画素だけを描く。src/srcset を設定せず、画素の読出しもしない。
    const canvas = doc.createElement("canvas");
    if (source instanceof HTMLImageElement && source.complete && source.naturalWidth > 0) {
      canvas.width = source.naturalWidth;
      canvas.height = source.naturalHeight;
    } else if (source instanceof HTMLCanvasElement) {
      canvas.width = source.width;
      canvas.height = source.height;
    } else return null;
    const bounds = source.getBoundingClientRect();
    canvas.className = source.getAttribute("class") ?? "";
    canvas.style.width = `${bounds.width}px`;
    canvas.style.height = `${bounds.height}px`;
    try {
      canvas.getContext("2d")?.drawImage(source as HTMLImageElement | HTMLCanvasElement, 0, 0);
    } catch {
      // 読み込めなかった画素のために通信や再取得は行わない。
    }
    return canvas;
  }
  if (svg ? !visualSvg.has(tag) : !visualHtml.has(tag)) return null;
  const copy = svg
    ? doc.createElementNS("http://www.w3.org/2000/svg", tag)
    : doc.createElement(tag === "form" ? "div" : tag);
  for (const { name, value } of Array.from(source.attributes)) {
    // SVG の形状属性は保持。ただし識別子・外部参照・イベントは保持しない。
    if (svg) {
      if (
        name === "id" ||
        name === "href" ||
        name === "xlink:href" ||
        name.startsWith("on") ||
        name.startsWith("data-") ||
        /url\s*\(/i.test(value)
      )
        continue;
    } else if (!visualHtmlAttributes.has(name) || (name === "style" && /url\s*\(/i.test(value))) {
      continue;
    }
    copy.setAttribute(name, value);
  }
  if (copy instanceof HTMLElement || copy instanceof SVGElement) {
    copy.style.setProperty("animation", "none", "important");
    copy.style.setProperty("transition", "none", "important");
    copy.style.setProperty("pointer-events", "none", "important");
  }
  if (source instanceof HTMLInputElement && copy instanceof HTMLInputElement) {
    // パスワードの元値は別ノードへコピーしない。見た目だけ伏せ字を表示する。
    if (source.type === "password" || isSecretField(source)) {
      copy.type = "password";
      copy.value = source.value ? "••••••••" : "";
    } else if (source.type !== "file") {
      copy.value = source.value;
    }
    copy.checked = source.checked;
    copy.indeterminate = source.indeterminate;
  } else if (source instanceof HTMLTextAreaElement && copy instanceof HTMLTextAreaElement) {
    copy.value = isSecretField(source) ? (source.value ? "••••••••" : "") : source.value;
  } else {
    for (const child of Array.from(source.childNodes)) {
      const visual = copyPaneVisual(child, doc, scroll);
      if (visual) copy.appendChild(visual);
    }
  }
  if (source instanceof HTMLSelectElement && copy instanceof HTMLSelectElement) {
    for (let i = 0; i < copy.options.length; i++) {
      const target = copy.options[i];
      if (target) target.selected = source.options[i]?.selected ?? false;
    }
  }
  if (copy instanceof HTMLButtonElement) copy.type = "button";
  if (
    copy instanceof HTMLInputElement ||
    copy instanceof HTMLTextAreaElement ||
    copy instanceof HTMLSelectElement ||
    copy instanceof HTMLButtonElement ||
    tag === "a"
  ) {
    copy.setAttribute("tabindex", "-1");
  }
  if (source.scrollLeft || source.scrollTop) {
    scroll.push({ node: copy, left: source.scrollLeft, top: source.scrollTop });
  }
  return copy;
}

function capturePane(group: HTMLDivElement, view: Window, detail: boolean): PaneSnapshot | null {
  const source = group.querySelector<HTMLElement>(activePaneSelector);
  if (!source) return null;
  const doc = group.ownerDocument;
  const scroll: PaneSnapshot["scroll"] = [];
  const copy = copyPaneVisual(source, doc, scroll);
  if (!(copy instanceof HTMLElement)) return null;
  const rect = source.getBoundingClientRect();
  // 固定位置の視覚コピーは旧ペインのスクロール範囲を広げない。
  // 旧ペインが実際に見えていたビューポート・スクロールポートの範囲でクリップする。
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(view.innerWidth, rect.right);
  let bottom = Math.min(view.innerHeight, rect.bottom);
  for (let parent = source.parentElement; parent; parent = parent.parentElement) {
    const computed = view.getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (/auto|scroll|hidden|clip/.test(computed.overflowX || computed.overflow)) {
      left = Math.max(left, bounds.left);
      right = Math.min(right, bounds.right);
    }
    if (/auto|scroll|hidden|clip/.test(computed.overflowY || computed.overflow)) {
      top = Math.max(top, bounds.top);
      bottom = Math.min(bottom, bounds.bottom);
    }
  }
  const ghost = doc.createElement("div");
  ghost.setAttribute("data-settings-exit", "true");
  ghost.setAttribute("inert", "");
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "10",
    clipPath: `inset(${[
      Math.max(0, top - rect.top),
      Math.max(0, rect.right - right),
      Math.max(0, rect.bottom - bottom),
      Math.max(0, left - rect.left),
    ]
      .map((px) => `${px}px`)
      .join(" ")})`,
  });
  Object.assign(copy.style, { opacity: "1", visibility: "visible" });
  ghost.appendChild(copy);
  return {
    detail,
    ghost,
    opacity: view.getComputedStyle(source).opacity || "1",
    scroll,
  };
}

// exported for the isolated remount regression test (real React layout effects / DOM).
export function usePaneGroup(detail: boolean, standalone: boolean) {
  const router = useRouter({ warn: false });
  const groupRef = useRef<HTMLDivElement>(null);
  const exitHostRef = useRef<HTMLDivElement>(null);
  const committedDetail = useRef(detail);
  const finishExit = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    committedDetail.current = detail;
    // A later in-place switch must not retain a snapshot of an older screen.
    return () => finishExit.current?.();
  }, [detail]);

  useLayoutEffect(() => {
    const group = groupRef.current;
    const exitHost = exitHostRef.current;
    if (!group || !exitHost || standalone) return;
    const doc = group.ownerDocument;
    const previous = leavingSettingsPane.get(doc);
    leavingSettingsPane.delete(doc);
    const view = doc.defaultView;
    const motion = view?.matchMedia?.(paneMotionQuery);
    if (
      previous &&
      previous.destination === router?.state.location &&
      previous.snapshot.detail !== committedDetail.current &&
      view &&
      view.performance.now() < previous.expiresAt &&
      motion?.matches
    ) {
      const incoming = group.querySelector<HTMLElement>(activePaneSelector);
      if (incoming) {
        const { ghost, opacity, scroll } = previous.snapshot;
        const ms = committedDetail.current ? 180 : 140;
        ghost.style.opacity = opacity;
        ghost.style.transition = "none";
        exitHost.appendChild(ghost);
        for (const { node, left, top } of scroll) {
          node.scrollLeft = left;
          node.scrollTop = top;
        }

        // 旧内容も新内容も開始値を確定し、同じ時点で目標値を変更する。
        incoming.style.transition = "none";
        incoming.style.opacity = "0";
        incoming.getBoundingClientRect();
        ghost.getBoundingClientRect();
        incoming.style.removeProperty("transition");
        incoming.style.removeProperty("opacity");
        ghost.style.removeProperty("transition");
        ghost.style.transitionProperty = "opacity";
        ghost.style.transitionDuration = `${ms}ms`;
        ghost.style.transitionTimingFunction = "var(--ease-standard, cubic-bezier(0.2, 0, 0, 1))";
        ghost.style.opacity = "0";
        ghost.getBoundingClientRect();

        let timer: number | undefined;
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (timer !== undefined) view.clearTimeout(timer);
          motion.removeEventListener("change", finish);
          view.removeEventListener("resize", finish);
          ghost.remove();
          if (finishExit.current === finish) finishExit.current = undefined;
        };
        finishExit.current = finish;
        motion.addEventListener("change", finish);
        view.addEventListener("resize", finish);
        if (typeof ghost.getAnimations === "function") {
          const transitions = ghost.getAnimations();
          if (transitions.length) {
            void Promise.allSettled(transitions.map((transition) => transition.finished)).then(
              finish,
            );
          } else finish();
        } else {
          timer = view.setTimeout(finish, ms);
        }
      }
    }

    return () => {
      finishExit.current?.();
      // Deletion の layout-effect cleanup は旧DOMが外される前に走る。
      if (!view || !group.isConnected || !view.matchMedia?.(paneMotionQuery).matches) return;
      // lazy 読込を挟んでも、同じ遷移先の location にだけ引き継ぐ。
      const destination = router?.state.location;
      if (destination && !/^\/settings(?:\/|$)/.test(destination.pathname)) return;
      const snapshot = capturePane(group, view, committedDetail.current);
      if (!snapshot) return;
      const marker = { snapshot, destination, expiresAt: view.performance.now() + remountWindowMs };
      leavingSettingsPane.set(doc, marker);
      const discard = () => {
        if (leavingSettingsPane.get(doc) === marker) leavingSettingsPane.delete(doc);
      };
      if (destination) view.setTimeout(discard, remountWindowMs);
      else queueMicrotask(discard);
    };
  }, [router, standalone]);

  return { groupRef, exitHostRef };
}

// 非表示面は遷移中も描画するが、通常フローと入力対象からは切り離す。
// visibility は opacity と一緒に切り替え、退場中に display:none で消さない。
const paneTransition =
  "transition-[opacity,visibility] ease-[var(--ease-standard,cubic-bezier(0.2,0,0,1))] motion-reduce:transition-none min-[960px]:transition-none";
const activePane = "visible opacity-100";
const inactivePane =
  "pointer-events-none invisible absolute inset-0 overflow-clip opacity-0 min-[960px]:pointer-events-auto min-[960px]:visible min-[960px]:static min-[960px]:overflow-visible min-[960px]:opacity-100";

// Only the same-tab, exact history entry can restore an origin across reload.
// No conversation contents are persisted. Direct entry defaults to main chat.
const origins = new WeakMap<object, string>();
const originKey = "settings:origin";
const inSettings = (path: string) => /^\/settings(?:\/|$)/.test(path);
function validOrigin(href: unknown) {
  const safe = sanitizeRelativeRedirect(href);
  if (!safe) return undefined;
  const path = safe.split(/[?#]/, 1)[0] ?? "";
  return path === "/" || /^\/projects\/[^/]+$/.test(path) ? safe : undefined;
}
function storedOrigin(location: ParsedLocation): string | undefined {
  try {
    const key = location.state.__TSR_key;
    const saved: unknown = JSON.parse(sessionStorage.getItem(originKey) ?? "null");
    if (key && isRecord(saved) && saved.key === key) return validOrigin(saved.href);
  } catch {
    // Storage may be disabled. The in-memory visit still has its origin.
  }
}
export function rememberSettingsOrigin(
  router: object,
  from: ParsedLocation | undefined,
  to: ParsedLocation,
) {
  if (!inSettings(to.pathname)) {
    origins.delete(router);
    try {
      sessionStorage.removeItem(originKey);
    } catch {
      /* no persistent state needed */
    }
    return;
  }
  const href =
    (from && inSettings(from.pathname)
      ? (origins.get(router) ?? storedOrigin(from))
      : from && validOrigin(from.href)) ??
    storedOrigin(to) ??
    "/";
  origins.set(router, href);
  try {
    const key = to.state.__TSR_key;
    if (key) sessionStorage.setItem(originKey, JSON.stringify({ key, href }));
  } catch {
    // No stored origin is required for the default main return.
  }
}

type ChatBackdrop = { title: string; messages: { id: string; text: string; own: boolean }[] };
async function readBackdrop(href: string, signal: AbortSignal): Promise<ChatBackdrop | null> {
  const match = /^\/projects\/([^/?#]+)/.exec(href);
  const projectId = match?.[1] ? decodeURIComponent(match[1]) : null;
  // A backdrop is a bounded read, never the live chat/composer or main-init POST.
  let raw: unknown;
  if (projectId) {
    const list = await fetchConversations({ projectId }, signal);
    raw = list.find((c) => c.scope_type === "project_stream" && c.project_id === projectId);
  } else {
    const response = await fetchJson("/api/v1/conversations/main", { cache: "no-store", signal });
    if (!response.ok || response.redirected || response.parseFailed) return null;
    raw = response.raw;
  }
  if (
    !isRecord(raw) ||
    raw.project_id !== projectId ||
    raw.scope_type !== (projectId ? "project_stream" : "main") ||
    typeof raw.id !== "string" ||
    !raw.id ||
    typeof raw.title !== "string" ||
    typeof raw.last_server_seq !== "number" ||
    !Number.isSafeInteger(raw.last_server_seq) ||
    raw.last_server_seq < 0
  )
    return null;
  const title = raw.title || (projectId ? "プロジェクト会話" : "メイン会話");
  if (!raw.last_server_seq) return { title, messages: [] };
  const id = raw.id;
  const query = new URLSearchParams({ before_seq: String(raw.last_server_seq + 1), limit: "8" });
  const result = await fetchJson(
    `/api/v1/conversations/${encodeURIComponent(id)}/messages?${query}`,
    { cache: "no-store", signal },
  );
  if (
    !result.ok ||
    result.redirected ||
    result.parseFailed ||
    !isRecord(result.raw) ||
    result.raw.conversation_id !== id ||
    !Array.isArray(result.raw.messages)
  )
    return null;
  const messages: ChatBackdrop["messages"] = [];
  for (const item of result.raw.messages.slice(-8)) {
    if (
      !isRecord(item) ||
      item.conversation_id !== id ||
      item.project_id !== projectId ||
      typeof item.id !== "string" ||
      typeof item.content_md !== "string"
    )
      return null;
    if (item.sender_type === "user" || item.sender_type === "ai_member")
      messages.push({
        id: item.id,
        text: item.content_md.slice(0, 600),
        own: item.sender_type === "user",
      });
  }
  return { title, messages };
}
function SettingsChatBackdrop({ href }: { href: string }) {
  const [chat, setChat] = useState<ChatBackdrop | null>(null);
  const [settled, settle] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    void readBackdrop(href, ctrl.signal).then(
      (value) => {
        if (!ctrl.signal.aborted) {
          setChat(value);
          settle(true);
        }
      },
      () => {
        if (!ctrl.signal.aborted) settle(true);
      },
    );
    return () => ctrl.abort();
  }, [href]);
  return (
    <div
      aria-hidden="true"
      inert
      className="settings-backdrop-chat"
      data-testid="settings-chat-backdrop"
    >
      <header>
        {chat?.title ?? (href.startsWith("/projects/") ? "プロジェクト会話" : "メイン会話")}
      </header>
      {chat ? (
        chat.messages.length ? (
          chat.messages.map((m) => (
            <p key={m.id} data-own={m.own}>
              {m.text}
            </p>
          ))
        ) : (
          <p>会話はありません</p>
        )
      ) : (
        <p>{settled ? "会話を取得できませんでした" : "会話を取得中"}</p>
      )}
    </div>
  );
}

export function SettingsShell({
  children,
  testId,
  standalone = false,
  headerAction,
}: SettingsShellProps) {
  // location は旧シェルの削除より先に変わる。表示面はこのシェル自身のルートで決める。
  const isDetailActive = useMatch({
    strict: false,
    select: (match) => match.routeId !== SETTINGS_INDEX_PATH,
  });
  const desktop = useSyncExternalStore(subscribeDesktop, readDesktop, readDesktopServer);
  const { groupRef, exitHostRef } = usePaneGroup(isDetailActive, standalone);
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const location = useRouterState({ select: (s) => s.location });
  const origin = origins.get(router) ?? storedOrigin(location) ?? "/";
  const { windows, pendingClose } = useWindows();
  // WindowHost's S13 drawer is a sibling portal, not a child native dialog.
  // Suspend this top layer while that detail owns focus, keeping this same
  // settings DOM and all its state. Restore modal ownership on detail close.
  const suspended =
    desktop &&
    (windows.some(
      (w) => w.presentation === "single-job-detail" && w.displayState !== "minimized",
    ) ||
      pendingClose?.key.startsWith("job:") === true);
  const modal = desktop && !suspended;
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (modal && typeof el.showModal === "function") el.showModal();
    else el.setAttribute("open", "");
    return () => {
      if (el.open && typeof el.close === "function") el.close();
      else el.removeAttribute("open");
    };
  }, [modal]);
  function closeSettings() {
    if (!suspended) void router.navigate({ href: origin, replace: true });
  }
  const listInert = !desktop && isDetailActive;
  const detailInert = !desktop && !isDetailActive;
  const duration = isDetailActive ? "duration-[180ms]" : "duration-[140ms]";

  return (
    <>
      {desktop && <SettingsChatBackdrop key={origin} href={origin} />}
      <dialog
        ref={dialog}
        aria-label={desktop ? "設定" : undefined}
        role={desktop ? undefined : "presentation"}
        aria-modal={modal || undefined}
        aria-hidden={suspended || undefined}
        inert={suspended || undefined}
        data-suspended={suspended || undefined}
        className="settings-window"
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (
            modal &&
            !dialog.current?.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')
          )
            closeSettings();
        }}
      >
        {desktop && (
          <button
            className="settings-dismiss"
            type="button"
            aria-label="設定を閉じる"
            onClick={closeSettings}
          >
            <X size={18} />
          </button>
        )}
        <div
          data-testid={testId ?? "settings-shell"}
          className="mx-auto w-full max-w-[var(--settings-content-max-width)]"
        >
          {!standalone && (
            <header className="mb-6 border-b border-border pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="hidden text-lg font-semibold text-foreground min-[960px]:block">
                  設定
                </h2>
                {headerAction}
              </div>
            </header>
          )}
          {standalone ? (
            <div>{children}</div>
          ) : (
            <div
              ref={groupRef}
              className="relative min-[960px]:static min-[960px]:grid min-[960px]:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] min-[960px]:items-start min-[960px]:gap-6"
            >
              <div
                data-testid="settings-category-list"
                data-settings-active={!isDetailActive}
                aria-hidden={listInert || undefined}
                ref={(node) => {
                  node?.toggleAttribute("inert", listInert);
                }}
                className={cn(paneTransition, duration, isDetailActive ? inactivePane : activePane)}
              >
                <SettingsTabs />
              </div>
              <div
                data-testid="settings-detail"
                data-settings-active={isDetailActive}
                aria-hidden={detailInert || undefined}
                ref={(node) => {
                  node?.toggleAttribute("inert", detailInert);
                }}
                className={cn(
                  "min-w-0",
                  paneTransition,
                  duration,
                  isDetailActive ? activePane : inactivePane,
                )}
              >
                {children}
              </div>
              <div
                ref={exitHostRef}
                aria-hidden="true"
                inert
                className="pointer-events-none contents"
              />
            </div>
          )}
        </div>
      </dialog>
    </>
  );
}
