// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentList } from "../documents/document-list-screen";
import { createMove, type Pane } from "../documents/note-move-core";
import { NotesWorkspace } from "../documents/notes-workspace";
import { PanelCreateHost } from "../frame/panel-create-host";
import { defaults, layout } from "../frame/v2/panes";
import { Refusal } from "../tasks/api";
import { ConversationApiError } from "./api";
import { CompanionNotes } from "./companion-notes";

const f = vi.hoisted(() => ({
  ids: [] as string[],
  mode: "ok",
  list: null as null | (() => Promise<void>),
  same: false,
  conversation: vi.fn(),
  opened: vi.fn(),
  canReplace: true,
  nav: vi.fn(),
  posts: vi.fn(),
  shellGo: null as null | (() => boolean | Promise<boolean>),
  waiting: null as null | (() => void),
  defer: false,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    search: _search,
    ...attrs
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    to: string;
    params?: unknown;
    search?: unknown;
  }) => <a {...attrs}>{children}</a>,
  useNavigate: () => f.nav,
  useSearch: () => ({}),
  useLocation: ({ select }: { select: (s: { hash: string }) => string }) => select({ hash: "" }),
  useBlocker: ({ shouldBlockFn }: { shouldBlockFn: () => boolean | Promise<boolean> }) => {
    f.shellGo = shouldBlockFn;
  },
}));
vi.mock("./api", async (imp) => ({
  ...(await imp<typeof import("./api")>()),
  fetchConversationDetail: f.conversation,
}));
vi.mock("../documents/documents-api", async (imp) => {
  const m = await imp<typeof import("../documents/documents-api")>();
  const { Refusal } = await import("../tasks/api");
  const row = (id: string) => ({
    id,
    title: f.same && id === "old" ? "test" : id,
    revision: 1,
    project_id: "p",
    doc_kind: "project_note",
    doc_status: "draft",
    is_favorite: 0,
    is_pinned_context: 0,
    updated_at: "2026-12-28T00:00:00Z",
    content_md: "",
  });
  return {
    ...m,
    createDocumentListUpdates: () => ({
      read: (request: () => unknown) => request(),
      listen: (w: Window, cb: () => unknown) => {
        w.addEventListener("notes:document-updated", cb);
        return () => w.removeEventListener("notes:document-updated", cb);
      },
    }),
    listing: async () => {
      const rows = f.ids.map(row);
      await f.list?.();
      return rows;
    },
    write: async (_path: string, _method: string, data: unknown) => {
      f.posts(data);
      if (f.defer)
        await new Promise<void>((r) => {
          f.waiting = r;
        });
      if (f.mode === "refusal")
        throw Object.assign(Object.create(Refusal.prototype), { code: "forbidden" });
      if (f.mode === "unknown") throw Error("offline");
      if (f.mode !== "omitted") f.ids.push("new");
      return row("new");
    },
  };
});
vi.mock("../documents/document-editor", () => ({
  Editor: ({
    title,
    body,
    update,
    disabled,
  }: {
    title: string;
    body: string;
    disabled: boolean;
    update: (t: string, b: string) => void;
  }) => (
    <>
      <input
        disabled={disabled}
        aria-label="作成タイトル"
        value={title}
        onChange={(e) => update(e.currentTarget.value, body)}
      />
      <textarea
        disabled={disabled}
        aria-label="作成本文"
        value={body}
        onChange={(e) => update(title, e.currentTarget.value)}
      />
    </>
  ),
}));
vi.mock("../documents/document-detail-screen", () => ({
  DocumentDetail: ({
    id,
    registerPanelControl,
    registerCentralControl,
    panelProof,
    readScope,
  }: {
    id: string;
    registerPanelControl?: (id: string, x: any) => void;
    registerCentralControl?: (id: string, x: any) => void;
    panelProof?: { ready: () => void };
    readScope: { displayAllowed: boolean };
  }) => {
    const [draft, setDraft] = useState(id);
    useEffect(() => {
      if (id === "new" && readScope.displayAllowed) f.opened(id);
    }, [id, readScope.displayAllowed]);
    const reg = registerPanelControl ?? registerCentralControl;
    useLayoutEffect(() => {
      reg?.(id, {
        canReplace: () => f.canReplace,
        canMove: () => f.canReplace,
        requestLeave: () => false,
      });
      return () => reg?.(id, null);
    }, [reg, id]);
    useEffect(() => {
      if (readScope.displayAllowed) panelProof?.ready();
    }, [readScope.displayAllowed, panelProof]);
    return readScope.displayAllowed ? (
      <input
        className="s18-heading-title"
        aria-label={`本文 ${id}`}
        value={draft}
        onChange={(e) => setDraft(e.currentTarget.value)}
      />
    ) : null;
  },
}));
vi.mock("../documents/note-move", () => ({
  useNoteSource: () => () => ({}),
  NoteGrip: () => null,
}));
vi.mock("../components/ui/use-modal-dialog", () => ({ useModalDialog: () => {} }));
vi.mock("../frame/unsaved-changes-context", () => ({ useRegisterUnsavedChanges: () => {} }));
const scope = { project: "p", conversation: "c", locked: false };
type Surface = "center" | "panel" | "route";
function mount(side: Surface) {
  if (side === "center") return render(<NotesWorkspace scope={scope} />);
  if (side === "panel")
    return render(
      <CompanionNotes
        {...{ onOpenCreateArea: () => f.nav("legacy-create-area") }}
        scope={scope}
        choices={new Map()}
      />,
    );
  return render(<DocumentList project="p" />);
}
async function create(side: Surface) {
  if (side === "panel") {
    fireEvent.click(screen.getByRole("button", { name: "ノート一覧を開く" }));
    const d = await screen.findByRole("dialog");
    fireEvent.click(await within(d).findByRole("button", { name: /新規/ }));
  } else {
    const b = await screen.findByRole("button", { name: "新規ノートを作成" });
    if (side === "center") await screen.findByLabelText("本文 old");
    fireEvent.click(b);
  }
  const input = await screen.findByRole("textbox", { name: "作成タイトル" });
  fireEvent.change(input, { target: { value: "test" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
}
beforeEach(() => {
  f.ids = ["old"];
  f.mode = "ok";
  f.nav.mockReset();
  f.posts.mockReset();
  f.canReplace = true;
  f.shellGo = null;
  f.waiting = null;
  f.defer = false;
  f.list = null;
  f.same = false;
  f.opened.mockReset();
  f.conversation.mockReset().mockResolvedValue({
    id: "c",
    project_id: "p",
    scope_type: "project_stream",
    is_archived: 0,
    project_status: "active",
    project_is_archived: false,
  });
});
afterEach(cleanup);
describe("作成の実入口、隔離されたHTTP・編集所有者", () => {
  it("中央は新しいIDを中央に表示して狭幅の編集面を選ぶ", async () => {
    const { container } = mount("center");
    await create("center");
    expect((await screen.findByLabelText("本文 new")).closest("[hidden]")).toBeNull();
    expect(container.querySelector(".central-notes")?.getAttribute("data-narrow-pane")).toBe(
      "editor",
    );
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it("右ドロワーから同面の新規編集へ移りタイトルにフォーカス", async () => {
    mount("panel");
    await screen.findByLabelText("本文 old");
    await create("panel");
    const input = await screen.findByLabelText("本文 new");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(f.nav).not.toHaveBeenCalled();
  });
  it("右の置換不可なら作成に進まず入力を失わない", async () => {
    f.canReplace = false;
    mount("panel");
    const old = await screen.findByLabelText("本文 old");
    fireEvent.click(screen.getByRole("button", { name: "ノート一覧を開く" }));
    fireEvent.click(
      await within(await screen.findByRole("dialog")).findByRole("button", { name: /新規/ }),
    );
    expect(
      screen.getByText("保存・入力の確認が済んでから別のノートを選んでください。"),
    ).toBeTruthy();
    expect(screen.queryByLabelText("作成タイトル")).toBeNull();
    expect(screen.getByLabelText("本文 old")).toBe(old);
  });
  it.each(["center", "panel", "route"] as const)(
    "%s: 拒否・結果不明は入力保持、開かない",
    async (side) => {
      for (const m of ["refusal", "unknown"]) {
        f.mode = m;
        mount(side);
        await create(side);
        await screen.findByText(
          m === "refusal" ? /作成できませんでした/ : /作成できたか確認できません/,
        );
        expect((screen.getByLabelText("作成タイトル") as HTMLInputElement).value).toBe("test");
        expect(screen.queryByLabelText("本文 new")).toBeNull();
        expect(f.nav).not.toHaveBeenCalled();
        cleanup();
      }
    },
  );
  it.each(["center", "panel"] as const)(
    "%s: 確定応答だけで新しい編集者を作らない",
    async (side) => {
      f.mode = "omitted";
      mount(side);
      await create(side);
      await screen.findByText(/保存済みですが/);
      expect(screen.queryByLabelText("本文 new")).toBeNull();
      expect(f.nav).not.toHaveBeenCalled();
    },
  );
  it.each(["center", "panel"] as const)(
    "%s 作成の確定をもう一方の一覧にも通知する",
    async (side) => {
      const { container } = render(
        <>
          <NotesWorkspace scope={scope} />
          <CompanionNotes
            {...{ onOpenCreateArea: () => f.nav("legacy-create-area") }}
            scope={scope}
            choices={new Map()}
          />
        </>,
      );
      await waitFor(() => expect(screen.getAllByLabelText("本文 old")).toHaveLength(2));
      const center = within(container.querySelector(".central-notes") as HTMLElement);
      const panel = within(container.querySelector(".u21-notes") as HTMLElement);
      if (side === "center") {
        fireEvent.click(center.getByRole("button", { name: "新規ノートを作成" }));
      } else {
        fireEvent.click(panel.getByRole("button", { name: "ノート一覧を開く" }));
        fireEvent.click(within(panel.getByRole("dialog")).getByRole("button", { name: /新規/ }));
      }
      fireEvent.change(screen.getByLabelText("作成タイトル"), { target: { value: "test" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await (side === "center" ? center : panel).findByLabelText("本文 new");
      if (side === "center") {
        fireEvent.click(panel.getByRole("button", { name: "ノート一覧を開く" }));
        await within(panel.getByRole("dialog")).findByText("new", {
          selector: ".u21-row-title > span",
        });
      } else
        await waitFor(() =>
          expect(container.querySelector('.central-notes a[data-doc="new"]')).not.toBeNull(),
        );
      expect(f.nav).not.toHaveBeenCalled();
    },
  );
  it("右で送信中に既存エディタの置換可否が変われば古い所有者を保持", async () => {
    f.defer = true;
    mount("panel");
    const old = await screen.findByLabelText("本文 old");
    fireEvent.change(old, { target: { value: "未保存の本文" } });
    await create("panel");
    await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
    f.canReplace = false;
    f.waiting?.();
    await screen.findByText(/保存済みですが/);
    expect((screen.getByLabelText("本文 old") as HTMLInputElement).value).toBe("未保存の本文");
    expect(screen.queryByLabelText("本文 new")).toBeNull();
  });
  it("単独ルートは従来のS18へ一度だけ遷移", async () => {
    mount("route");
    await create("route");
    await waitFor(() =>
      expect(f.nav).toHaveBeenCalledWith({
        to: "/documents/$documentId",
        params: { documentId: "new" },
      }),
    );
    expect(f.posts).toHaveBeenCalledTimes(1);
    expect(f.nav).toHaveBeenCalledTimes(1);
  });
  it("保留中のシェル遷移をホストのオープンより優先", async () => {
    f.defer = true;
    mount("center");
    await create("center");
    await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
    const blocked = f.shellGo?.();
    f.waiting?.();
    expect(await blocked).toBe(false);
    expect(screen.queryByLabelText("本文 new")).toBeNull();
    expect(f.nav).not.toHaveBeenCalled();
  });
});
function PaneToggleFixture() {
  const [right, R] = useState(true);
  const [choices] = useState(() => new Map<string, string>());
  return (
    <PanelCreateHost scope={scope}>
      <button type="button" onClick={() => R((v) => !v)}>
        ペイン切替
      </button>
      {right && <CompanionNotes scope={scope} choices={choices} />}
    </PanelCreateHost>
  );
}

// Production owner above the same conditional aside; keep the original input assertion.
it("フレームのview.right条件相当の折りたたみ・再展開で未保存の作成内容を失わない", async () => {
  render(<PaneToggleFixture />);
  await screen.findByLabelText("本文 old");
  fireEvent.click(screen.getByRole("button", { name: "ノート一覧を開く" }));
  fireEvent.click(
    await within(await screen.findByRole("dialog")).findByRole("button", { name: /新規/ }),
  );
  fireEvent.change(await screen.findByLabelText("作成タイトル"), {
    target: { value: "未保存タイトル" },
  });
  fireEvent.click(screen.getByText("ペイン切替"));
  fireEvent.click(screen.getByText("ペイン切替"));
  expect((screen.queryByLabelText("作成タイトル") as HTMLInputElement | null)?.value).toBe(
    "未保存タイトル",
  );
});

function ResponsivePanel({
  membership = "c",
  locked = false,
}: {
  membership?: string | null;
  locked?: boolean;
}) {
  const [width, set] = useState(1280);
  const [choices] = useState(() => new Map<string, string>());
  const s = membership === null ? null : { ...scope, conversation: membership, locked };
  const view = layout(width, defaults());
  return (
    <PanelCreateHost scope={s}>
      <button type="button" onClick={() => set(760)}>
        狭幅
      </button>
      <button type="button" onClick={() => set(1280)}>
        広幅
      </button>
      {view.right > 0 && (
        <aside>
          <CompanionNotes scope={s} choices={choices} />
        </aside>
      )}
    </PanelCreateHost>
  );
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
async function startPanel() {
  await screen.findByLabelText("本文 old");
  click("ノート一覧を開く");
  fireEvent.click(
    await within(await screen.findByRole("dialog")).findByRole("button", { name: /新規/ }),
  );
  return (await screen.findByLabelText("作成タイトル")) as HTMLInputElement;
}
it("実レイアウトの幅0から本文・タイトル・作成状態を復元する", async () => {
  render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "width" } });
  fireEvent.change(screen.getByLabelText("作成本文"), { target: { value: "本文の続き" } });
  fireEvent.click(screen.getByLabelText("正本として保存"));
  click("狭幅");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
  click("広幅");
  expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe("width");
  expect((screen.getByLabelText("作成本文") as HTMLTextAreaElement).value).toBe("本文の続き");
  expect((screen.getByLabelText("正本として保存") as HTMLInputElement).checked).toBe(true);
  expect(f.posts).not.toHaveBeenCalled();
});
it("未確定POSTを畳んで戻しても送信中は二重保存できず、確定後は新しいIDを開く", async () => {
  f.defer = true;
  render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "待機" } });
  click("保存");
  await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
  click("狭幅");
  click("広幅");
  expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe("待機");
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  click("保存");
  expect(f.posts).toHaveBeenCalledTimes(1);
  await act(async () => f.waiting?.());
  await screen.findByLabelText("本文 new");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
});
it("畳んでいる間の成功は入力を消し同一所属の確認済みIDだけを渡す", async () => {
  f.defer = true;
  render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "済" } });
  click("保存");
  await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
  click("狭幅");
  await act(async () => f.waiting?.());
  click("広幅");
  await screen.findByLabelText("本文 new");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
  expect(f.posts).toHaveBeenCalledTimes(1);
});
it("畳んだ間の不明応答を復元、一覧照会後も同一operation_idで再試行", async () => {
  f.defer = true;
  f.mode = "unknown";
  render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "不明" } });
  click("保存");
  await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
  click("狭幅");
  await act(async () => f.waiting?.());
  click("広幅");
  await screen.findByText(/作成できたか確認できません/);
  click("一覧で確認する");
  await screen.findByText(/一覧ではまだ/);
  click("狭幅");
  click("広幅");
  expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe("不明");
  f.defer = false;
  f.mode = "ok";
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  click("保存");
  await screen.findByLabelText("本文 new");
  expect(f.posts).toHaveBeenCalledTimes(2);
  expect(f.posts.mock.calls[1]).toEqual(f.posts.mock.calls[0]);
});
it("入力なしの開閉ではフォームを復元しない。明示破棄した入力も復元しない", async () => {
  render(<ResponsivePanel />);
  await startPanel();
  click("狭幅");
  click("広幅");
  await screen.findByLabelText("本文 old");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
  fireEvent.change(await startPanel(), { target: { value: "破棄" } });
  click("キャンセル");
  click("破棄して閉じる");
  click("狭幅");
  click("広幅");
  await screen.findByLabelText("本文 old");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
});
it("幅0で所属を喪失した後、同じ文字列の所属へ戻っても旧入力・遅延応答は復帰しない", async () => {
  f.defer = true;
  const m = render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "旧所属の入力" } });
  click("保存");
  await waitFor(() => expect(f.waiting).toBeTypeOf("function"));
  click("狭幅");
  m.rerender(<ResponsivePanel membership={null} />);
  m.rerender(<ResponsivePanel />);
  click("広幅");
  await screen.findByLabelText("本文 old");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
  await act(async () => f.waiting?.());
  expect(screen.queryByLabelText("本文 new")).toBeNull();
  expect(f.posts).toHaveBeenCalledTimes(1);
});

it("フォームが畳まれていてもシェル離脱の取消と明示破棄は同じ入力を保護する", async () => {
  render(<ResponsivePanel />);
  fireEvent.change(await startPanel(), { target: { value: "隠れた入力" } });
  click("狭幅");
  let first: boolean | Promise<boolean> | undefined;
  act(() => {
    first = f.shellGo?.();
  });
  await screen.findByText("未保存の変更があります");
  click("キャンセル");
  expect(await first).toBe(true);
  click("広幅");
  expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe(
    "隠れた入力",
  );
  click("狭幅");
  let second: boolean | Promise<boolean> | undefined;
  act(() => {
    second = f.shellGo?.();
  });
  await screen.findByText("未保存の変更があります");
  click("破棄して閉じる");
  expect(await second).toBe(false);
  click("広幅");
  await screen.findByLabelText("本文 old");
  expect(screen.queryByLabelText("作成タイトル")).toBeNull();
  expect(f.posts).not.toHaveBeenCalled();
});

describe("Fix-V : POSTの証拠・所属の失効・離脱・再展開", () => {
  it.each(["panel", "center", "route"] as const)(
    "%s: 同内容の既存文書は今回のPOSTの証拠ではない",
    async (side) => {
      f.same = true;
      f.mode = "unknown";
      mount(side);
      await create(side);
      await screen.findByText(/作成できたか確認できません/);
      click("一覧で確認する");
      await screen.findByText(/同じ内容.*今回.*確認でき/);
      expect((screen.getByLabelText("作成タイトル") as HTMLInputElement).value).toBe("test");
      expect(screen.queryByText("作成済みの文書を開く")).toBeNull();
      expect(f.nav).not.toHaveBeenCalled();
      f.mode = "ok";
      click("保存");
      if (side === "route") await waitFor(() => expect(f.nav).toHaveBeenCalledOnce());
      else await screen.findByLabelText("本文 new");
      expect(f.posts).toHaveBeenCalledTimes(2);
      expect(f.posts.mock.calls[0]?.[0]?.operation_id).toBeTruthy();
      expect(f.posts.mock.calls[1]).toEqual(f.posts.mock.calls[0]);
    },
  );
  it.each([401, 403, 0])("右フォーム側の一覧: %i", async (status) => {
    f.mode = "unknown";
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "draft" } });
    click("保存");
    await screen.findByText(/作成できたか確認できません/);
    f.list = async () => {
      throw status ? new Refusal(status, "denied", undefined) : Error("offline");
    };
    click("一覧で確認する");
    if (status) {
      await waitFor(() => expect(screen.queryByLabelText("作成タイトル")).toBeNull());
      await screen.findByText("この所属のノートは閲覧できません");
      expect(screen.queryByLabelText("本文 old")).toBeNull();
    } else await screen.findByText(/一覧を取得できず/);
    f.list = null;
    click("狭幅");
    click("広幅");
    if (status) {
      await screen.findByLabelText("本文 old");
      expect(screen.queryByLabelText("作成タイトル")).toBeNull();
    } else {
      expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe(
        "draft",
      );
      expect(screen.getByRole("button", { name: "一覧で確認する" })).toBeTruthy();
    }
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it.each(["center", "route"] as const)("%s: 照合401は明示拒否", async (side) => {
    f.mode = "unknown";
    mount(side);
    await create(side);
    await screen.findByText(/作成できたか確認できません/);
    f.list = async () => {
      throw new Refusal(401, "denied", undefined);
    };
    click("一覧で確認する");
    await screen.findByText(/denied/);
    expect(screen.queryByText("一覧で確認する")).toBeNull();
    expect((screen.getByLabelText("作成タイトル") as HTMLInputElement).value).toBe("test");
  });
  it("隠れたまま権限を再確認して同じIDで一度再送し、成功後だけ離脱", async () => {
    f.mode = "unknown";
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "retry" } });
    click("保存");
    await screen.findByText(/作成できたか確認できません/);
    click("狭幅");
    let result: boolean | Promise<boolean> | undefined;
    act(() => {
      result = f.shellGo?.();
    });
    f.mode = "ok";
    f.defer = true;
    click("保存して閉じる");
    await waitFor(() => expect(f.posts).toHaveBeenCalledTimes(2));
    expect(f.conversation).toHaveBeenCalledTimes(1);
    expect(f.posts.mock.calls[1]).toEqual(f.posts.mock.calls[0]);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => f.waiting?.());
    expect(await result).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(f.opened).not.toHaveBeenCalled();
  });
  it.each([
    "owner",
    "archive",
    "unknown",
    "wrong-project",
    "list-offline",
    "duplicate-list",
    "post-unknown",
  ])("隠れた離脱の保存は %s で先に進めない", async (mode) => {
    const m = render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "keep" } });
    click("狭幅");
    if (mode === "duplicate-list") f.ids.push("old");
    if (mode === "owner") m.rerender(<ResponsivePanel locked />);
    if (mode === "archive" || mode === "wrong-project")
      f.conversation.mockResolvedValue({
        id: "c",
        scope_type: "project_stream",
        project_id: mode === "archive" ? "p" : "q",
        is_archived: 0,
        project_status: mode === "archive" ? "archived" : "active",
      });
    if (mode === "unknown") f.conversation.mockRejectedValue(Error("offline"));
    if (mode === "list-offline")
      f.list = async () => {
        throw Error("offline");
      };
    if (mode === "post-unknown") f.mode = "unknown";
    let result: boolean | Promise<boolean> | undefined;
    act(() => {
      result = f.shellGo?.();
    });
    const save = screen.queryByRole("button", { name: "保存して閉じる" });
    if (save) {
      fireEvent.click(save);
      await screen.findByRole("alert");
    }
    expect(f.posts).toHaveBeenCalledTimes(mode === "post-unknown" ? 1 : 0);
    click("キャンセル");
    expect(await result).toBe(true);
    f.list = null;
    if (mode === "duplicate-list") f.ids = ["old"];
    click("広幅");
    expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe("keep");
  });
  it("隠れた一覧の返答前に現在の所属が閲覧専用へ変わるとPOSTしない", async () => {
    const m = render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "new draft" } });
    click("狭幅");
    let resume: (() => void) | undefined;
    f.list = () =>
      new Promise<void>((resolve) => {
        resume = resolve;
      });
    let route: boolean | Promise<boolean> | undefined;
    act(() => {
      route = f.shellGo?.();
    });
    click("保存して閉じる");
    await waitFor(() => expect(resume).toBeTypeOf("function"));
    m.rerender(<ResponsivePanel locked />);
    await act(async () => resume?.());
    await screen.findByRole("alert");
    expect(f.posts).not.toHaveBeenCalled();
    click("キャンセル");
    expect(await route).toBe(true);
  });
  it("成功IDの所属一覧が一時的に不明でも再確認で一度だけ引き継ぐ", async () => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "retry the list" } });
    f.list = async () => {
      throw Error("offline");
    };
    click("保存");
    await screen.findByText("ノート一覧を確認できません");
    expect(screen.queryByLabelText("本文 new")).toBeNull();
    f.list = null;
    click("一覧を再確認");
    await screen.findByLabelText("本文 new");
    expect(f.opened).toHaveBeenCalledTimes(1);
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it("再確認の途中で再マウントしても、古い一覧では開かず有効な新一覧で一度だけ開く", async () => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "handoff" } });
    const reads: (() => void)[] = [];
    f.list = () => new Promise<void>((resolve) => reads.push(resolve));
    click("保存");
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    const old = reads.splice(0);
    click("狭幅");
    click("広幅");
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    await act(async () =>
      old.forEach((r) => {
        r();
      }),
    );
    expect(screen.queryByLabelText("本文 new")).toBeNull();
    f.list = null;
    await act(async () =>
      reads.splice(0).forEach((r) => {
        r();
      }),
    );
    await screen.findByLabelText("本文 new");
    expect(f.opened).toHaveBeenCalledTimes(1);
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
});

const reject = vi.fn(),
  release = vi.fn();
function Transfer({ locked = false, adopted = false }: { locked?: boolean; adopted?: boolean }) {
  const [choices] = useState(() => new Map<string, string>());
  const [consumed, markConsumed] = useState(false);
  const [pending, incoming] = useState<null | {
    id: string;
    project: string;
    adopted: boolean;
    t: string;
  }>(null);
  const [moves] = useState(() =>
    createMove({
      scope: () => "c",
      token: () => "c-move",
      check: async () => true,
      stage: () => incoming({ id: "third", project: "p", adopted: false, t: "c-move" }),
      cancel: () => incoming(null),
      changed: () => {},
      reject,
      commit: () => incoming({ id: "third", project: "p", adopted: true, t: "c-move" }),
    }),
  );
  return (
    <PanelCreateHost scope={{ ...scope, locked }}>
      <button
        type="button"
        onClick={() => {
          const p: Pane = "center";
          const t = moves.start({
            pane: p,
            id: "third",
            project: "p",
            valid: () => true,
            permit: (f) => f(),
            release,
          });
          if (t) void moves.drop("panel", t);
        }}
      >
        中央から右へ
      </button>
      <CompanionNotes
        scope={{ ...scope, locked }}
        choices={choices}
        consume={() => {
          markConsumed(true);
          incoming(null);
        }}
        incoming={
          adopted && !consumed
            ? { id: "third", project: "p", adopted: true, t: "already" }
            : pending
        }
        ready={(t) => moves.ready(t)}
        refuse={(t) => moves.refused(t)}
      />
    </PanelCreateHost>
  );
}

describe("Fix-V 残件：転送と権限の確定", () => {
  const captured = () => {
    let decision: boolean | Promise<boolean> | undefined;
    act(() => {
      decision = f.shellGo?.();
    });
    return decision;
  };
  const detail = {
    id: "c",
    scope_type: "project_stream",
    project_id: "p",
    is_archived: 0,
    project_is_archived: false,
    project_status: "active",
  };

  it.each([
    ["会話", { is_archived: 1 }],
    ["プロジェクト", { project_is_archived: true }],
    ["非アクティブ", { project_status: "archived" }],
  ] as const)("確定した読取専用（%s）では保存は消え、取消・保持・破棄は残る", async (_, delta) => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "保持する本文" } });
    click("狭幅");
    f.conversation.mockResolvedValue({ ...detail, ...delta });
    const leave = captured();
    click("保存して閉じる");
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "保存して閉じる" })).toBeNull();
    expect(f.posts).not.toHaveBeenCalled();
    click("キャンセル");
    expect(await leave).toBe(true);
    click("広幅");
    expect(((await screen.findByLabelText("作成タイトル")) as HTMLInputElement).value).toBe(
      "保持する本文",
    );
    await waitFor(() => expect(f.conversation).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    click("狭幅");
    const discard = captured();
    expect(screen.queryByRole("button", { name: "保存して閉じる" })).toBeNull();
    click("破棄して閉じる");
    expect(await discard).toBe(false);
    expect(f.posts).not.toHaveBeenCalled();
  });
  it("再表示だけでは解錠せず、新しい同一所属の有効な詳細が届いて初めて保存を戻す", async () => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "later" } });
    click("狭幅");
    f.conversation.mockResolvedValueOnce({ ...detail, project_status: "archived" });
    const leave = captured();
    click("保存して閉じる");
    await screen.findByRole("alert");
    click("キャンセル");
    expect(await leave).toBe(true);
    let resolve!: (v: typeof detail) => void;
    f.conversation.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    click("広幅");
    await waitFor(() => expect(f.conversation).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    await act(async () => resolve(detail));
    click("保存");
    await screen.findByLabelText("本文 new");
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  it.each(["other", "offline", "403"])("確定後の再確認が %s なら解錠しない", async (mode) => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "証拠待ち" } });
    click("狭幅");
    f.conversation.mockResolvedValueOnce({ ...detail, project_is_archived: true });
    const leave = captured();
    click("保存して閉じる");
    await screen.findByRole("alert");
    click("キャンセル");
    expect(await leave).toBe(true);
    if (mode === "other") f.conversation.mockResolvedValueOnce({ ...detail, project_id: "other" });
    else
      f.conversation.mockRejectedValueOnce(
        mode === "403" ? new ConversationApiError("拒否", 403) : Error("offline"),
      );
    click("広幅");
    if (mode === "403") {
      await screen.findByText("この所属のノートは閲覧できません");
      expect(screen.queryByLabelText("作成タイトル")).toBeNull();
    } else {
      await waitFor(() => expect(f.conversation).toHaveBeenCalledTimes(2));
      expect((screen.getByLabelText("作成タイトル") as HTMLInputElement).value).toBe("証拠待ち");
    }
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(f.posts).not.toHaveBeenCalled();
  });
  it("一過性失敗は保存を消さず、同じ離脱で再確認して1回だけ保存", async () => {
    render(<ResponsivePanel />);
    fireEvent.change(await startPanel(), { target: { value: "retry" } });
    click("狭幅");
    f.conversation.mockRejectedValueOnce(Error("offline"));
    const go = captured();
    click("保存して閉じる");
    await screen.findByRole("alert");
    expect(f.posts).not.toHaveBeenCalled();
    click("保存して閉じる");
    expect(await go).toBe(false);
    expect(f.conversation).toHaveBeenCalledTimes(2);
    expect(f.posts).toHaveBeenCalledTimes(1);
  });
  async function pendingList() {
    f.ids.push("third");
    const panel = render(<Transfer />);
    fireEvent.change(await startPanel(), { target: { value: "新しいB" } });
    const reads: (() => void)[] = [];
    f.list = () => new Promise<void>((r) => reads.push(r));
    click("保存");
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    return {
      panel,
      finish: async () => {
        f.list = null;
        await act(async () => {
          for (const resolve of reads.splice(0)) resolve();
        });
      },
    };
  }
  it("Bの確定後・一覧待ち中の中央Cを拒否しても、Bは確認後に1回だけ選択", async () => {
    reject.mockClear();
    release.mockClear();
    const { finish } = await pendingList();
    click("中央から右へ");
    await waitFor(() => expect(reject).toHaveBeenCalledOnce());
    expect(release).not.toHaveBeenCalled();
    expect(f.opened).not.toHaveBeenCalled();
    await finish();
    await screen.findByLabelText("本文 new");
    expect(f.opened).toHaveBeenCalledTimes(1);
    expect(f.posts).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/保存済みです。表示できる状態/)).toBeNull();
  });
  it.each(["adopted", "locked", "401", "403"])(
    "Bの引渡しは正当な終了 %s で保留しない",
    async (mode) => {
      const { panel, finish } = await pendingList();
      if (mode === "adopted" || mode === "locked") {
        panel.rerender(<Transfer adopted={mode === "adopted"} locked={mode === "locked"} />);
      } else {
        f.list = async () => {
          throw new Refusal(Number(mode), "denied", undefined);
        };
        act(() => {
          window.dispatchEvent(
            new CustomEvent("notes:document-updated", { detail: { id: "new" } }),
          );
        });
      }
      await screen.findByText(/保存済みです。表示できる状態/);
      await finish();
      if (mode === "adopted") await screen.findByLabelText("本文 third");
      expect(f.opened).not.toHaveBeenCalled();
      expect(f.posts).toHaveBeenCalledTimes(1);
    },
  );
});
