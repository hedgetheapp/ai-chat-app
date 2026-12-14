import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UnsavedChangesProvider,
  useRegisterUnsavedChanges,
  useUnsavedChanges,
} from "../frame/unsaved-changes-context";
import { loadPersistedWindow, WINDOWS_STORAGE_KEY } from "./storage";
import { toWindowDirtyId, type WindowContentProps, type WindowSaveHandler } from "./types";
import { WindowHost } from "./window-host";
import { useWindows, WindowsProvider } from "./windows-context";

interface MockMatchMediaController {
  setWide(wide: boolean): void;
}

function installMatchMediaMock(initialWide: boolean): MockMatchMediaController {
  let wide = initialWide;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const mockMediaQueryList: MediaQueryList = {
    get matches() {
      return wide;
    },
    media: "(min-width: 768px)",
    onchange: null,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.add(listener as (event: MediaQueryListEvent) => void);
      }
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.delete(listener as (event: MediaQueryListEvent) => void);
      }
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  };

  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation(() => mockMediaQueryList),
  );

  return {
    setWide(nextWide: boolean) {
      wide = nextWide;
      const event = { matches: nextWide, media: "(min-width: 768px)" } as MediaQueryListEvent;
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

interface ProbeContentProps {
  readonly contentProps: WindowContentProps;
  readonly onMount?: () => void;
  readonly saveHandler?: WindowSaveHandler | null;
  readonly initialDirty?: boolean;
}

function ProbeContent({
  contentProps,
  onMount,
  saveHandler,
  initialDirty = false,
}: ProbeContentProps) {
  const { dirtyId, registerSaveHandler, target, form } = contentProps;
  const [text, setText] = useState(initialDirty ? "初期未保存" : "");
  const isDirty = text.length > 0;

  useRegisterUnsavedChanges(dirtyId, isDirty);

  const onMountRef = useRef(onMount);
  onMountRef.current = onMount;

  useEffect(() => {
    onMountRef.current?.();
  }, []);

  useEffect(() => {
    if (saveHandler === undefined) return;
    return registerSaveHandler(saveHandler);
  }, [registerSaveHandler, saveHandler]);

  return (
    <div data-testid={`probe-content-${target.id}`}>
      <span data-testid={`probe-form-${target.id}`}>{form}</span>
      <input
        aria-label={`入力-${target.id}`}
        data-testid={`probe-input-${target.id}`}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

function installPointerEventPolyfillIfNeeded(): void {
  if (typeof window.PointerEvent !== "undefined") {
    return;
  }

  class MockPointerEvent extends MouseEvent {
    readonly pointerId: number;

    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
    }
  }

  vi.stubGlobal("PointerEvent", MockPointerEvent);
}

interface TestHarnessProps {
  readonly controls: (
    api: ReturnType<typeof useWindows>,
    unsaved: ReturnType<typeof useUnsavedChanges>,
  ) => React.ReactNode;
}

function TestHarness({ controls }: TestHarnessProps) {
  const api = useWindows();
  const unsaved = useUnsavedChanges();
  return (
    <div>
      <div data-testid="controls">{controls(api, unsaved)}</div>
      <WindowHost />
    </div>
  );
}

function renderWindowsApp(
  controls: (
    api: ReturnType<typeof useWindows>,
    unsaved: ReturnType<typeof useUnsavedChanges>,
  ) => React.ReactNode,
  options?: { readonly initialWide?: boolean },
) {
  const media = installMatchMediaMock(options?.initialWide ?? true);

  const utils = render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <TestHarness controls={controls} />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );

  return { ...utils, media };
}

describe("WindowsProvider + WindowHost", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(WINDOWS_STORAGE_KEY);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("re-opening the same target does not duplicate, brings it to front, and restores if minimized", () => {
    let latestApi!: ReturnType<typeof useWindows>;

    renderWindowsApp((api) => {
      latestApi = api;
      return (
        <>
          <button
            type="button"
            data-testid="open-a"
            onClick={() =>
              api.open({
                target: { kind: "job", id: "a" },
                title: "ジョブA",
                initialForm: "floating",
                renderContent: (props) => <ProbeContent contentProps={props} />,
              })
            }
          >
            Aを開く
          </button>
          <button
            type="button"
            data-testid="open-b"
            onClick={() =>
              api.open({
                target: { kind: "job", id: "b" },
                title: "ジョブB",
                initialForm: "floating",
                renderContent: (props) => <ProbeContent contentProps={props} />,
              })
            }
          >
            Bを開く
          </button>
        </>
      );
    });

    fireEvent.click(screen.getByTestId("open-a"));
    fireEvent.click(screen.getByTestId("open-b"));

    expect(latestApi.windows).toHaveLength(2);
    const panelA = screen.getByTestId("window-panel-job:a");
    const panelB = screen.getByTestId("window-panel-job:b");
    expect(Number(panelB.style.zIndex)).toBeGreaterThan(Number(panelA.style.zIndex));

    // A を最小化（通常→最小化）
    fireEvent.click(screen.getByTestId("window-minimize-job:a"));
    expect(screen.getByTestId("window-minimized-bar-job:a")).toBeInTheDocument();

    // 同一対象 A を再 open -> ウィンドウ数は増えず、前面化し、通常へ復元される
    fireEvent.click(screen.getByTestId("open-a"));
    expect(latestApi.windows).toHaveLength(2);
    expect(screen.queryByTestId("window-minimized-bar-job:a")).not.toBeInTheDocument();
    expect(screen.getByTestId("window-titlebar-job:a")).toBeInTheDocument();
    expect(Number(panelA.style.zIndex)).toBeGreaterThan(Number(panelB.style.zIndex));

    // 最大化→最小化→再 open で最大化状態へ復元される
    fireEvent.click(screen.getByTestId("window-maximize-job:a"));
    expect(latestApi.windows.find((w) => w.key === "job:a")?.displayState).toBe("maximized");
    fireEvent.click(screen.getByTestId("window-minimize-job:a"));
    expect(latestApi.windows.find((w) => w.key === "job:a")?.displayState).toBe("minimized");
    fireEvent.click(screen.getByTestId("open-a"));
    expect(latestApi.windows.find((w) => w.key === "job:a")?.displayState).toBe("maximized");
    expect(latestApi.windows).toHaveLength(2);
  });

  it("preserves mounted content instance and input value across drawer <-> floating switches without close confirmation", () => {
    let mountCount = 0;

    renderWindowsApp((api) => (
      <button
        type="button"
        data-testid="open-note"
        onClick={() =>
          api.open({
            target: { kind: "note", id: "n1" },
            title: "ノート1",
            initialForm: "drawer",
            renderContent: (props) => (
              <ProbeContent
                contentProps={props}
                onMount={() => {
                  mountCount += 1;
                }}
              />
            ),
          })
        }
      >
        ノートを開く
      </button>
    ));

    fireEvent.click(screen.getByTestId("open-note"));
    expect(mountCount).toBe(1);
    expect(screen.getByTestId("probe-form-n1")).toHaveTextContent("drawer");

    const input = screen.getByTestId("probe-input-n1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "切替テスト入力" } });
    expect(input.value).toBe("切替テスト入力");

    // ドロワー → フローティング（未保存でも閉鎖確認は出ず、アンマウントされない）
    fireEvent.click(screen.getByTestId("window-switch-floating-note:n1"));
    expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
    expect(mountCount).toBe(1);
    expect(screen.getByTestId("probe-form-n1")).toHaveTextContent("floating");
    expect((screen.getByTestId("probe-input-n1") as HTMLInputElement).value).toBe("切替テスト入力");

    // フローティング → ドロワー
    fireEvent.click(screen.getByTestId("window-switch-drawer-note:n1"));
    expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
    expect(mountCount).toBe(1);
    expect(screen.getByTestId("probe-form-n1")).toHaveTextContent("drawer");
    expect((screen.getByTestId("probe-input-n1") as HTMLInputElement).value).toBe("切替テスト入力");
  });

  it("asks close confirmation when replacing a dirty drawer and keeps original on cancel", () => {
    renderWindowsApp((api) => (
      <>
        <button
          type="button"
          data-testid="open-note-1"
          onClick={() =>
            api.open({
              target: { kind: "note", id: "n1" },
              title: "ノート1",
              initialForm: "drawer",
              renderContent: (props) => <ProbeContent contentProps={props} />,
            })
          }
        >
          ノート1
        </button>
        <button
          type="button"
          data-testid="open-note-2"
          onClick={() =>
            api.open({
              target: { kind: "note", id: "n2" },
              title: "ノート2",
              initialForm: "drawer",
              renderContent: (props) => <ProbeContent contentProps={props} />,
            })
          }
        >
          ノート2
        </button>
      </>
    ));

    fireEvent.click(screen.getByTestId("open-note-1"));
    fireEvent.change(screen.getByTestId("probe-input-n1"), { target: { value: "未保存テキスト" } });

    // 別対象をドロワーで開こうとすると閉鎖確認が出る
    fireEvent.click(screen.getByTestId("open-note-2"));
    expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("window-panel-note:n1")).toBeInTheDocument();
    expect(screen.queryByTestId("window-panel-note:n2")).not.toBeInTheDocument();

    // キャンセルすると置き換わらない
    fireEvent.click(screen.getByTestId("window-close-confirm-cancel"));
    expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("window-panel-note:n1")).toBeInTheDocument();
    expect((screen.getByTestId("probe-input-n1") as HTMLInputElement).value).toBe("未保存テキスト");
    expect(screen.queryByTestId("window-panel-note:n2")).not.toBeInTheDocument();

    // 再度開いて「破棄して閉じる」を選ぶと置き換わる
    fireEvent.click(screen.getByTestId("open-note-2"));
    fireEvent.click(screen.getByTestId("window-close-confirm-discard"));
    expect(screen.queryByTestId("window-panel-note:n1")).not.toBeInTheDocument();
    expect(screen.getByTestId("window-panel-note:n2")).toBeInTheDocument();
  });

  describe("close confirmation dialog", () => {
    it("shows 3 options when save handler is registered, closes on save success, and stays open on save failure", async () => {
      let shouldSucceed = false;
      const saveSpy = vi.fn(async () => shouldSucceed);

      renderWindowsApp((api) => (
        <button
          type="button"
          data-testid="open-saveable"
          onClick={() =>
            api.open({
              target: { kind: "note", id: "saveable" },
              title: "保存可能ノート",
              initialForm: "floating",
              renderContent: (props) => <ProbeContent contentProps={props} saveHandler={saveSpy} />,
            })
          }
        >
          開く
        </button>
      ));

      fireEvent.click(screen.getByTestId("open-saveable"));
      fireEvent.change(screen.getByTestId("probe-input-saveable"), {
        target: { value: "保存対象" },
      });

      fireEvent.click(screen.getByTestId("window-close-note:saveable"));

      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "保存して閉じる" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "破棄して閉じる" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "キャンセル" })).toBeInTheDocument();

      // 保存失敗（false 返却）では閉じない
      fireEvent.click(screen.getByTestId("window-close-confirm-save"));
      await waitFor(() => {
        expect(screen.getByTestId("window-close-confirm-error")).toBeInTheDocument();
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("window-panel-note:saveable")).toBeInTheDocument();

      // 例外送出でも閉じない
      saveSpy.mockRejectedValueOnce(new Error("network failed"));
      fireEvent.click(screen.getByTestId("window-close-confirm-save"));
      await waitFor(() => {
        expect(saveSpy).toHaveBeenCalledTimes(2);
      });
      expect(screen.getByTestId("window-panel-note:saveable")).toBeInTheDocument();
      expect(screen.getByTestId("window-close-confirm-error")).toBeInTheDocument();

      // 保存成功で閉じる
      shouldSucceed = true;
      fireEvent.click(screen.getByTestId("window-close-confirm-save"));
      await waitFor(() => {
        expect(screen.queryByTestId("window-panel-note:saveable")).not.toBeInTheDocument();
      });
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
    });

    it("omits '保存して閉じる' when no save handler is registered", () => {
      renderWindowsApp((api) => (
        <button
          type="button"
          data-testid="open-nosave"
          onClick={() =>
            api.open({
              target: { kind: "note", id: "nosave" },
              title: "保存なしノート",
              initialForm: "floating",
              renderContent: (props) => <ProbeContent contentProps={props} />,
            })
          }
        >
          開く
        </button>
      ));

      fireEvent.click(screen.getByTestId("open-nosave"));
      fireEvent.change(screen.getByTestId("probe-input-nosave"), { target: { value: "変更あり" } });
      fireEvent.click(screen.getByTestId("window-close-note:nosave"));

      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "保存して閉じる" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "破棄して閉じる" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "キャンセル" })).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));
      expect(screen.queryByTestId("window-panel-note:nosave")).not.toBeInTheDocument();
    });
  });

  describe("Esc focus and IME rules", () => {
    it("closes only the topmost floating window when focus is inside it, ignores Esc when focus is outside, and ignores Esc during IME composition", () => {
      renderWindowsApp((api) => (
        <>
          <input data-testid="outside-input" aria-label="背面入力" />
          <button
            type="button"
            data-testid="open-1"
            onClick={() =>
              api.open({
                target: { kind: "job", id: "f1" },
                title: "フローティング1",
                initialForm: "floating",
                renderContent: (props) => <ProbeContent contentProps={props} />,
              })
            }
          >
            1
          </button>
          <button
            type="button"
            data-testid="open-2"
            onClick={() =>
              api.open({
                target: { kind: "job", id: "f2" },
                title: "フローティング2",
                initialForm: "floating",
                renderContent: (props) => <ProbeContent contentProps={props} />,
              })
            }
          >
            2
          </button>
        </>
      ));

      fireEvent.click(screen.getByTestId("open-1"));
      fireEvent.click(screen.getByTestId("open-2"));

      // ウィンドウ外（背面入力）にフォーカスがある場合は Esc で閉じない
      const outsideInput = screen.getByTestId("outside-input");
      outsideInput.focus();
      expect(outsideInput).toHaveFocus();
      fireEvent.keyDown(outsideInput, { key: "Escape" });
      expect(screen.getByTestId("window-panel-job:f1")).toBeInTheDocument();
      expect(screen.getByTestId("window-panel-job:f2")).toBeInTheDocument();

      // 最前面（f2）内の入力へフォーカスした状態で IME 変換中（isComposing: true）なら閉じない
      const f2Input = screen.getByTestId("probe-input-f2");
      f2Input.focus();
      expect(f2Input).toHaveFocus();
      fireEvent.keyDown(f2Input, { key: "Escape", isComposing: true });
      expect(screen.getByTestId("window-panel-job:f2")).toBeInTheDocument();

      // compositionstart〜compositionend の間も閉じない
      fireEvent.compositionStart(f2Input);
      fireEvent.keyDown(f2Input, { key: "Escape" });
      expect(screen.getByTestId("window-panel-job:f2")).toBeInTheDocument();
      fireEvent.compositionEnd(f2Input);

      // 変換終了後の通常 Esc で最前面（f2）だけが閉じ、f1 は残る
      fireEvent.keyDown(f2Input, { key: "Escape" });
      expect(screen.queryByTestId("window-panel-job:f2")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-panel-job:f1")).toBeInTheDocument();
    });

    it("does not close drawer on Esc while IME is composing, and closes after composition ends", () => {
      renderWindowsApp((api) => (
        <button
          type="button"
          data-testid="open-drawer"
          onClick={() =>
            api.open({
              target: { kind: "job", id: "d1" },
              title: "ドロワー1",
              initialForm: "drawer",
              renderContent: (props) => <ProbeContent contentProps={props} />,
            })
          }
        >
          開く
        </button>
      ));

      fireEvent.click(screen.getByTestId("open-drawer"));
      const input = screen.getByTestId("probe-input-d1");
      input.focus();

      fireEvent.keyDown(input, { key: "Escape", isComposing: true });
      expect(screen.getByTestId("window-panel-job:d1")).toBeInTheDocument();

      fireEvent.keyDown(input, { key: "Escape", isComposing: false });
      expect(screen.queryByTestId("window-panel-job:d1")).not.toBeInTheDocument();
    });
  });

  describe("narrow viewport (sheet form)", () => {
    it("renders as sheet and closes the first target when opening a second (with close confirmation if dirty)", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-s1"
                onClick={() =>
                  api.open({
                    target: { kind: "note", id: "s1" },
                    title: "シート1",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                S1
              </button>
              <button
                type="button"
                data-testid="open-s2"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "s2" },
                    title: "シート2",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                S2
              </button>
              <button
                type="button"
                data-testid="open-s3"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "s3" },
                    title: "シート3",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                S3
              </button>
            </>
          );
        },
        { initialWide: false },
      );

      expect(latestApi.isNarrow).toBe(true);

      // 1つ目を開くとシート形になる
      fireEvent.click(screen.getByTestId("open-s1"));
      expect(screen.getByTestId("window-sheet-header-note:s1")).toBeInTheDocument();
      expect(screen.getByTestId("probe-form-s1")).toHaveTextContent("sheet");

      // dirty にする
      fireEvent.change(screen.getByTestId("probe-input-s1"), { target: { value: "未保存" } });

      // 2つ目を開こうとすると閉鎖確認が出る（キャンセルで1つ目が残る）
      fireEvent.click(screen.getByTestId("open-s2"));
      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();
      expect(screen.getByTestId("window-panel-note:s1")).toBeInTheDocument();
      expect(screen.queryByTestId("window-panel-job:s2")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("window-close-confirm-cancel"));
      expect(screen.getByTestId("window-panel-note:s1")).toBeInTheDocument();
      expect(screen.queryByTestId("window-panel-job:s2")).not.toBeInTheDocument();

      // 破棄すると1つ目が閉じて2つ目が開く
      fireEvent.click(screen.getByTestId("open-s2"));
      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));
      expect(screen.queryByTestId("window-panel-note:s1")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-sheet-header-job:s2")).toBeInTheDocument();
      expect(latestApi.windows).toHaveLength(1);

      // clean な2つ目の状態で3つ目を開くと確認なしで2つ目が閉じて3つ目になる
      fireEvent.click(screen.getByTestId("open-s3"));
      expect(screen.queryByTestId("window-panel-job:s2")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-sheet-header-job:s3")).toBeInTheDocument();
      expect(latestApi.windows).toHaveLength(1);
    });

    it("hides non-topmost windows without unmounting when transitioning wide -> narrow -> wide", () => {
      let mountA = 0;
      let mountB = 0;

      const { media } = renderWindowsApp(
        (api) => (
          <>
            <button
              type="button"
              data-testid="open-a"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "wa" },
                  title: "WA",
                  initialForm: "floating",
                  renderContent: (props) => (
                    <ProbeContent
                      contentProps={props}
                      onMount={() => {
                        mountA += 1;
                      }}
                    />
                  ),
                })
              }
            >
              A
            </button>
            <button
              type="button"
              data-testid="open-b"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "wb" },
                  title: "WB",
                  initialForm: "floating",
                  renderContent: (props) => (
                    <ProbeContent
                      contentProps={props}
                      onMount={() => {
                        mountB += 1;
                      }}
                    />
                  ),
                })
              }
            >
              B
            </button>
          </>
        ),
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.click(screen.getByTestId("open-b"));
      fireEvent.change(screen.getByTestId("probe-input-wa"), { target: { value: "Aの下書き" } });

      // 広幅 → 狭幅：最前面 B のみシート表示、A は非表示で保持
      act(() => {
        media.setWide(false);
      });
      expect(screen.getByTestId("window-sheet-header-job:wb")).toBeInTheDocument();
      expect(screen.queryByTestId("window-sheet-header-job:wa")).not.toBeInTheDocument();
      expect(mountA).toBe(1);
      expect(mountB).toBe(1);

      // 狭幅 → 広幅：両方フローティングへ復元され、A の入力値も保持される
      act(() => {
        media.setWide(true);
      });
      expect(screen.getByTestId("window-titlebar-job:wa")).toBeInTheDocument();
      expect(screen.getByTestId("window-titlebar-job:wb")).toBeInTheDocument();
      expect((screen.getByTestId("probe-input-wa") as HTMLInputElement).value).toBe("Aの下書き");
      expect(mountA).toBe(1);
      expect(mountB).toBe(1);
    });
  });

  describe("review round 1 regressions", () => {
    it("P-01a: preserves user floating geometry across wide -> narrow -> wide host size round-trip", () => {
      let latestApi!: ReturnType<typeof useWindows>;
      const userGeometry = { x: 400, y: 100, width: 500, height: 400 };

      const { media } = renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <button
              type="button"
              data-testid="open-p01a"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p01a" },
                  title: "P01a",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              開く
            </button>
          );
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      fireEvent.click(screen.getByTestId("open-p01a"));
      act(() => {
        latestApi.setGeometry("job:p01a", userGeometry);
      });
      expect(latestApi.windows.find((w) => w.key === "job:p01a")?.geometry).toEqual(userGeometry);

      act(() => {
        media.setWide(false);
        latestApi.setHostSize({ width: 390, height: 844 });
      });

      act(() => {
        media.setWide(true);
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      expect(latestApi.windows.find((w) => w.key === "job:p01a")?.geometry).toEqual(userGeometry);
    });

    it("P-01b: does not overwrite persisted wide geometry when re-opening target in narrow viewport", () => {
      let latestApi!: ReturnType<typeof useWindows>;
      const userGeometry = { x: 400, y: 100, width: 500, height: 400 };

      const { media } = renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <button
              type="button"
              data-testid="open-p01b"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p01b" },
                  title: "P01b",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              開く
            </button>
          );
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      fireEvent.click(screen.getByTestId("open-p01b"));
      act(() => {
        latestApi.setGeometry("job:p01b", userGeometry);
      });
      act(() => {
        latestApi.close("job:p01b");
      });
      expect(loadPersistedWindow("job:p01b")?.geometry).toEqual(userGeometry);

      act(() => {
        media.setWide(false);
        latestApi.setHostSize({ width: 390, height: 844 });
      });

      fireEvent.click(screen.getByTestId("open-p01b"));

      expect(latestApi.windows.find((w) => w.key === "job:p01b")?.geometry).toEqual(userGeometry);
      expect(loadPersistedWindow("job:p01b")?.geometry).toEqual(userGeometry);
    });

    it("P-01c: renders newly opened floating panel within current host bounds when host resizes during close confirmation", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      const { media } = renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-a"
                onClick={() =>
                  api.open({
                    target: { kind: "note", id: "p01c-a" },
                    title: "シートA",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                A
              </button>
              <button
                type="button"
                data-testid="open-b"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p01c-b" },
                    title: "フローティングB",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                B
              </button>
            </>
          );
        },
        { initialWide: false },
      );

      act(() => {
        latestApi.setHostSize({ width: 390, height: 844 });
      });

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.change(screen.getByTestId("probe-input-p01c-a"), {
        target: { value: "未保存内容" },
      });

      fireEvent.click(screen.getByTestId("open-b"));
      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();

      act(() => {
        media.setWide(true);
        latestApi.setHostSize({ width: 1040, height: 500 });
      });

      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();

      const panelB = screen.getByTestId("window-panel-job:p01c-b");
      const top = Number.parseFloat(panelB.style.top);
      const height = Number.parseFloat(panelB.style.height);
      const left = Number.parseFloat(panelB.style.left);
      const width = Number.parseFloat(panelB.style.width);

      expect(Number.isFinite(top)).toBe(true);
      expect(Number.isFinite(height)).toBe(true);
      expect(height).toBeLessThanOrEqual(476);
      expect(top + height).toBeLessThanOrEqual(500);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + width).toBeLessThanOrEqual(1040);
    });

    it("P-02a: selects visible frontmost drawer A (not higher-zIndex floating B) as narrow sheet", () => {
      const { media } = renderWindowsApp(
        (api) => (
          <>
            <button
              type="button"
              data-testid="open-a"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p02a-a" },
                  title: "ドロワーA",
                  initialForm: "drawer",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              A
            </button>
            <button
              type="button"
              data-testid="open-b"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p02a-b" },
                  title: "フローティングB",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              B
            </button>
          </>
        ),
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.click(screen.getByTestId("open-b"));

      act(() => {
        media.setWide(false);
      });

      expect(screen.getByTestId("window-sheet-header-job:p02a-a")).toBeInTheDocument();
      expect(screen.queryByTestId("window-sheet-header-job:p02a-b")).not.toBeInTheDocument();
    });

    it("P-02b: replaces drawer A (keeping floating B) when opening default drawer C in narrow mode and returning to wide", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      const { media } = renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-a"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p02b-a" },
                    title: "ドロワーA",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                A
              </button>
              <button
                type="button"
                data-testid="open-b"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p02b-b" },
                    title: "フローティングB",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                B
              </button>
              <button
                type="button"
                data-testid="open-c"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p02b-c" },
                    title: "ドロワーC",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                C
              </button>
            </>
          );
        },
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.click(screen.getByTestId("open-b"));

      act(() => {
        media.setWide(false);
      });

      fireEvent.click(screen.getByTestId("open-c"));

      expect(latestApi.windows.map((w) => w.key).sort()).toEqual(["job:p02b-b", "job:p02b-c"]);
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "job:p02b-c",
      ]);

      act(() => {
        media.setWide(true);
      });

      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "job:p02b-c",
      ]);
      expect(screen.getByTestId("window-drawer-header-job:p02b-c")).toBeInTheDocument();
      expect(screen.queryByTestId("window-panel-job:p02b-a")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-titlebar-job:p02b-b")).toBeInTheDocument();
    });

    it("P-02c: confirms unsaved drawer A when opening C in narrow mode, preserves A on cancel, and replaces with C on discard", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      const { media } = renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-a"
                onClick={() =>
                  api.open({
                    target: { kind: "note", id: "p02c-a" },
                    title: "ノートA",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                A
              </button>
              <button
                type="button"
                data-testid="open-b"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p02c-b" },
                    title: "フローティングB",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                B
              </button>
              <button
                type="button"
                data-testid="open-c"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "p02c-c" },
                    title: "ドロワーC",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                C
              </button>
            </>
          );
        },
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.change(screen.getByTestId("probe-input-p02c-a"), {
        target: { value: "Aの未保存入力" },
      });
      fireEvent.click(screen.getByTestId("open-b"));

      act(() => {
        media.setWide(false);
      });

      fireEvent.click(screen.getByTestId("open-c"));
      const confirmDialog = screen.getByTestId("window-close-confirm-dialog");
      expect(confirmDialog).toBeInTheDocument();
      expect(latestApi.pendingClose?.key).toBe("note:p02c-a");
      expect(confirmDialog).toHaveTextContent("ノートA");
      expect((screen.getByTestId("probe-input-p02c-a") as HTMLInputElement).value).toBe(
        "Aの未保存入力",
      );

      // キャンセルで A がシートのまま残り C は開かない
      fireEvent.click(screen.getByTestId("window-close-confirm-cancel"));
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-sheet-header-note:p02c-a")).toBeInTheDocument();
      expect((screen.getByTestId("probe-input-p02c-a") as HTMLInputElement).value).toBe(
        "Aの未保存入力",
      );
      expect(screen.queryByTestId("window-panel-job:p02c-c")).not.toBeInTheDocument();

      // 再度 C を開いて破棄すると A が閉じ C が開く
      fireEvent.click(screen.getByTestId("open-c"));
      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));
      expect(screen.queryByTestId("window-panel-note:p02c-a")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-sheet-header-job:p02c-c")).toBeInTheDocument();

      // 広幅へ戻すとドロワーは C の1つで B が残る
      act(() => {
        media.setWide(true);
      });
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "job:p02c-c",
      ]);
      expect(screen.getByTestId("window-drawer-header-job:p02c-c")).toBeInTheDocument();
      expect(screen.getByTestId("window-titlebar-job:p02c-b")).toBeInTheDocument();
    });

    it("P-03: keeps at most one drawer on sequential open calls within the same event and prevents same-key duplicates", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-ab-same-event"
                onClick={() => {
                  api.open({
                    target: { kind: "job", id: "p03-a" },
                    title: "ドロワーA",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  });
                  api.open({
                    target: { kind: "job", id: "p03-b" },
                    title: "ドロワーB",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  });
                }}
              >
                A→B連続オープン
              </button>
              <button
                type="button"
                data-testid="open-same-key-twice"
                onClick={() => {
                  api.open({
                    target: { kind: "job", id: "p03-c" },
                    title: "ドロワーC",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  });
                  api.open({
                    target: { kind: "job", id: "p03-c" },
                    title: "ドロワーC",
                    initialForm: "drawer",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  });
                }}
              >
                同一キー連続オープン
              </button>
            </>
          );
        },
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-ab-same-event"));

      const drawersAfterAB = latestApi.windows.filter((w) => w.form === "drawer");
      expect(drawersAfterAB.length).toBeLessThanOrEqual(1);
      expect(drawersAfterAB.map((w) => w.key)).toEqual(["job:p03-b"]);
      expect(screen.queryByTestId("window-panel-job:p03-a")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-drawer-header-job:p03-b")).toBeInTheDocument();

      act(() => {
        latestApi.close("job:p03-b");
      });

      fireEvent.click(screen.getByTestId("open-same-key-twice"));

      expect(latestApi.windows.filter((w) => w.key === "job:p03-c")).toHaveLength(1);
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "job:p03-c",
      ]);
    });

    it("P-04: preserves and restores scrollTop without remounting across wide -> narrow -> wide", () => {
      let mountA = 0;

      const { media } = renderWindowsApp(
        (api) => (
          <>
            <button
              type="button"
              data-testid="open-a"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p04-a" },
                  title: "フローティングA",
                  initialForm: "floating",
                  renderContent: (props) => (
                    <ProbeContent
                      contentProps={props}
                      onMount={() => {
                        mountA += 1;
                      }}
                    />
                  ),
                })
              }
            >
              A
            </button>
            <button
              type="button"
              data-testid="open-b"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "p04-b" },
                  title: "フローティングB",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              B
            </button>
          </>
        ),
        { initialWide: true },
      );

      fireEvent.click(screen.getByTestId("open-a"));
      fireEvent.click(screen.getByTestId("open-b"));
      expect(mountA).toBe(1);

      const contentA = screen.getByTestId("window-content-job:p04-a");
      contentA.scrollTop = 120;
      fireEvent.scroll(contentA);

      act(() => {
        media.setWide(false);
      });
      expect(screen.getByTestId("window-sheet-header-job:p04-b")).toBeInTheDocument();
      expect(screen.queryByTestId("window-sheet-header-job:p04-a")).not.toBeInTheDocument();

      // ブラウザの display:none による scrollTop リセットを模擬
      contentA.scrollTop = 0;

      act(() => {
        media.setWide(true);
      });

      expect(mountA).toBe(1);
      expect(screen.getByTestId("window-content-job:p04-a").scrollTop).toBe(120);
    });
  });

  describe("review round 2 regressions", () => {
    it("T-R2-01a: drags normal floating window from clamped visual position after host shrinks", () => {
      installPointerEventPolyfillIfNeeded();
      let latestApi!: ReturnType<typeof useWindows>;

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <button
              type="button"
              data-testid="open-r2-01a"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "r2-01a" },
                  title: "R2-01a",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              開く
            </button>
          );
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      fireEvent.click(screen.getByTestId("open-r2-01a"));
      act(() => {
        latestApi.setGeometry("job:r2-01a", { x: 400, y: 100, width: 500, height: 400 });
      });

      // ホストだけ 640×800 へ縮小（表示 x=128、保存 x=400 のまま）
      act(() => {
        latestApi.setHostSize({ width: 640, height: 800 });
      });

      const panel = screen.getByTestId("window-panel-job:r2-01a");
      expect(panel.style.left).toBe("128px");
      expect(latestApi.windows.find((w) => w.key === "job:r2-01a")?.geometry.x).toBe(400);

      // タイトルバーを左へ 40px ドラッグ（押下だけでは保存値を変えない）
      const titlebar = screen.getByTestId("window-titlebar-job:r2-01a");
      fireEvent.pointerDown(titlebar, { pointerId: 1, button: 0, clientX: 300, clientY: 120 });
      expect(latestApi.windows.find((w) => w.key === "job:r2-01a")?.geometry.x).toBe(400);

      fireEvent.pointerMove(titlebar, { pointerId: 1, button: 0, clientX: 260, clientY: 120 });
      fireEvent.pointerUp(titlebar, { pointerId: 1, button: 0, clientX: 260, clientY: 120 });

      const updated = latestApi.windows.find((w) => w.key === "job:r2-01a");
      expect(updated?.geometry).toEqual({ x: 88, y: 100, width: 500, height: 400 });
      expect(loadPersistedWindow("job:r2-01a")?.geometry.x).toBe(88);
      expect(panel.style.left).toBe("88px");
    });

    it("T-R2-01b: drags minimized bar from clamped visual position after host shrinks, keeps minimized, and restores on next click", () => {
      installPointerEventPolyfillIfNeeded();
      let latestApi!: ReturnType<typeof useWindows>;

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <button
              type="button"
              data-testid="open-r2-01b"
              onClick={() =>
                api.open({
                  target: { kind: "job", id: "r2-01b" },
                  title: "R2-01b",
                  initialForm: "floating",
                  renderContent: (props) => <ProbeContent contentProps={props} />,
                })
              }
            >
              開く
            </button>
          );
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      fireEvent.click(screen.getByTestId("open-r2-01b"));
      act(() => {
        latestApi.minimize("job:r2-01b");
        latestApi.setMinimizedPosition("job:r2-01b", { x: 400, y: 100 });
      });

      // ホストだけ 640×800 へ縮小（表示 x=308、保存 x=400 のまま）
      act(() => {
        latestApi.setHostSize({ width: 640, height: 800 });
      });

      const panel = screen.getByTestId("window-panel-job:r2-01b");
      expect(panel.style.left).toBe("308px");
      expect(latestApi.windows.find((w) => w.key === "job:r2-01b")?.minimizedPosition).toEqual({
        x: 400,
        y: 100,
      });

      // バーのタイトルボタンを左へ 40px ドラッグ
      const titleButton = screen.getByTestId("window-restore-job:r2-01b");
      fireEvent.pointerDown(titleButton, { pointerId: 1, button: 0, clientX: 350, clientY: 120 });
      expect(latestApi.windows.find((w) => w.key === "job:r2-01b")?.minimizedPosition?.x).toBe(400);

      fireEvent.pointerMove(titleButton, { pointerId: 1, button: 0, clientX: 310, clientY: 120 });
      fireEvent.pointerUp(titleButton, { pointerId: 1, button: 0, clientX: 310, clientY: 120 });
      // ドラッグ直後にブラウザが送る click は抑止され、最小化が維持される
      fireEvent.click(titleButton);

      const dragged = latestApi.windows.find((w) => w.key === "job:r2-01b");
      expect(dragged?.minimizedPosition).toEqual({ x: 268, y: 100 });
      expect(loadPersistedWindow("job:r2-01b")?.minimizedPosition).toEqual({ x: 268, y: 100 });
      expect(panel.style.left).toBe("268px");
      expect(dragged?.displayState).toBe("minimized");
      expect(screen.getByTestId("window-minimized-bar-job:r2-01b")).toBeInTheDocument();

      // その後のクリックで復元する
      fireEvent.click(screen.getByTestId("window-restore-job:r2-01b"));
      expect(latestApi.windows.find((w) => w.key === "job:r2-01b")?.displayState).toBe("normal");
      expect(screen.getByTestId("window-titlebar-job:r2-01b")).toBeInTheDocument();
      expect(screen.queryByTestId("window-minimized-bar-job:r2-01b")).not.toBeInTheDocument();
    });

    it("T-R2-01c: preserves saved floating geometry and minimized position across host width round-trip without drag", () => {
      installPointerEventPolyfillIfNeeded();
      let latestApi!: ReturnType<typeof useWindows>;
      const initialGeometry = { x: 400, y: 100, width: 500, height: 400 };
      const initialMinimizedPos = { x: 400, y: 100 };

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return (
            <>
              <button
                type="button"
                data-testid="open-r2-01c-normal"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "r2-01c-normal" },
                    title: "R2-01c通常",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                通常
              </button>
              <button
                type="button"
                data-testid="open-r2-01c-min"
                onClick={() =>
                  api.open({
                    target: { kind: "job", id: "r2-01c-min" },
                    title: "R2-01c最小化",
                    initialForm: "floating",
                    renderContent: (props) => <ProbeContent contentProps={props} />,
                  })
                }
              >
                最小化
              </button>
            </>
          );
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      fireEvent.click(screen.getByTestId("open-r2-01c-normal"));
      fireEvent.click(screen.getByTestId("open-r2-01c-min"));

      act(() => {
        latestApi.setGeometry("job:r2-01c-normal", initialGeometry);
        latestApi.minimize("job:r2-01c-min");
        latestApi.setMinimizedPosition("job:r2-01c-min", initialMinimizedPos);
      });

      // 操作なしで幅を縮小（1040×800 -> 640×800）
      act(() => {
        latestApi.setHostSize({ width: 640, height: 800 });
      });

      expect(screen.getByTestId("window-panel-job:r2-01c-normal").style.left).toBe("128px");
      expect(screen.getByTestId("window-panel-job:r2-01c-min").style.left).toBe("308px");

      // 移動なし押下でも保存値は変わらない
      const normalTitlebar = screen.getByTestId("window-titlebar-job:r2-01c-normal");
      fireEvent.pointerDown(normalTitlebar, {
        pointerId: 1,
        button: 0,
        clientX: 200,
        clientY: 120,
      });
      fireEvent.pointerUp(normalTitlebar, {
        pointerId: 1,
        button: 0,
        clientX: 200,
        clientY: 120,
      });

      // 幅を元へ戻す（640×800 -> 1040×800）
      act(() => {
        latestApi.setHostSize({ width: 1040, height: 800 });
      });

      expect(latestApi.windows.find((w) => w.key === "job:r2-01c-normal")?.geometry).toEqual(
        initialGeometry,
      );
      expect(loadPersistedWindow("job:r2-01c-normal")?.geometry).toEqual(initialGeometry);
      expect(screen.getByTestId("window-panel-job:r2-01c-normal").style.left).toBe("400px");

      expect(latestApi.windows.find((w) => w.key === "job:r2-01c-min")?.minimizedPosition).toEqual(
        initialMinimizedPos,
      );
      expect(loadPersistedWindow("job:r2-01c-min")?.minimizedPosition).toEqual(initialMinimizedPos);
      expect(screen.getByTestId("window-panel-job:r2-01c-min").style.left).toBe("400px");
    });

    it("T-R2-02a: re-checks latest drawers on discard after sequential open(B) -> switchForm(A, floating) -> open(C) within one act", () => {
      let latestApi!: ReturnType<typeof useWindows>;

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return null;
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02a-a" },
          title: "ノートA",
          initialForm: "drawer",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      fireEvent.change(screen.getByTestId("probe-input-r2-02a-a"), {
        target: { value: "Aの未保存内容" },
      });

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02a-b" },
          title: "ノートB",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
        latestApi.switchForm("note:r2-02a-a", "floating");
        latestApi.open({
          target: { kind: "note", id: "r2-02a-c" },
          title: "ノートC",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      expect(latestApi.pendingClose?.key).toBe("note:r2-02a-a");
      expect(screen.getByTestId("window-close-confirm-dialog")).toBeInTheDocument();

      // A の確認を「破棄して閉じる」
      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));

      expect(latestApi.pendingClose).toBeNull();
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();

      const drawers = latestApi.windows.filter((w) => w.form === "drawer");
      expect(drawers.map((w) => w.key)).toEqual(["note:r2-02a-b"]);
      expect(latestApi.windows.some((w) => w.key === "note:r2-02a-a")).toBe(false);
      expect(latestApi.windows.some((w) => w.key === "note:r2-02a-c")).toBe(false);
      expect(screen.queryByTestId("window-panel-note:r2-02a-a")).not.toBeInTheDocument();
      expect(screen.queryByTestId("window-panel-note:r2-02a-c")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-drawer-header-note:r2-02a-b")).toBeInTheDocument();
    });

    it("T-R2-02b: preserves dirty A and leaves only C as drawer on cancel after sequential open(B) -> switchForm(A, floating) -> open(C)", () => {
      let latestApi!: ReturnType<typeof useWindows>;
      let latestUnsaved!: ReturnType<typeof useUnsavedChanges>;

      renderWindowsApp(
        (api, unsaved) => {
          latestApi = api;
          latestUnsaved = unsaved;
          return null;
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02b-a" },
          title: "ノートA",
          initialForm: "drawer",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      fireEvent.change(screen.getByTestId("probe-input-r2-02b-a"), {
        target: { value: "Aの未保存入力" },
      });

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02b-b" },
          title: "ノートB",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
        latestApi.switchForm("note:r2-02b-a", "floating");
        latestApi.open({
          target: { kind: "note", id: "r2-02b-c" },
          title: "ノートC",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      expect(latestApi.pendingClose?.key).toBe("note:r2-02b-a");

      // A の確認をキャンセル
      fireEvent.click(screen.getByTestId("window-close-confirm-cancel"));

      expect(latestApi.pendingClose).toBeNull();
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
      expect(latestApi.windows.some((w) => w.key === "note:r2-02b-a")).toBe(true);
      expect(latestUnsaved.dirtyIds.has(toWindowDirtyId("note:r2-02b-a"))).toBe(true);
      expect((screen.getByTestId("probe-input-r2-02b-a") as HTMLInputElement).value).toBe(
        "Aの未保存入力",
      );
      expect(latestApi.windows.some((w) => w.key === "note:r2-02b-b")).toBe(false);
      expect(screen.queryByTestId("window-panel-note:r2-02b-b")).not.toBeInTheDocument();
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "note:r2-02b-c",
      ]);
      expect(screen.getByTestId("window-drawer-header-note:r2-02b-c")).toBeInTheDocument();
    });

    it("T-R2-02c: re-checks latest drawers on save-and-close after sequential open(B) -> switchForm(A, floating) -> open(C)", async () => {
      let latestApi!: ReturnType<typeof useWindows>;
      const saveSpy = vi.fn(async () => true);

      renderWindowsApp(
        (api) => {
          latestApi = api;
          return null;
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02c-a" },
          title: "ノートA",
          initialForm: "drawer",
          renderContent: (props) => <ProbeContent contentProps={props} saveHandler={saveSpy} />,
        });
      });

      fireEvent.change(screen.getByTestId("probe-input-r2-02c-a"), {
        target: { value: "Aの保存対象" },
      });

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02c-b" },
          title: "ノートB",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
        latestApi.switchForm("note:r2-02c-a", "floating");
        latestApi.open({
          target: { kind: "note", id: "r2-02c-c" },
          title: "ノートC",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      expect(latestApi.pendingClose?.key).toBe("note:r2-02c-a");
      expect(screen.getByTestId("window-close-confirm-save")).toBeInTheDocument();

      // A の確認を「保存して閉じる」
      fireEvent.click(screen.getByTestId("window-close-confirm-save"));

      await waitFor(() => {
        expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
      });

      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(latestApi.pendingClose).toBeNull();
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "note:r2-02c-b",
      ]);
      expect(latestApi.windows.some((w) => w.key === "note:r2-02c-a")).toBe(false);
      expect(latestApi.windows.some((w) => w.key === "note:r2-02c-c")).toBe(false);
      expect(screen.queryByTestId("window-panel-note:r2-02c-a")).not.toBeInTheDocument();
      expect(screen.queryByTestId("window-panel-note:r2-02c-c")).not.toBeInTheDocument();
      expect(screen.getByTestId("window-drawer-header-note:r2-02c-b")).toBeInTheDocument();
    });

    it("T-R2-02d: prompts confirmation for dirty C after discarding A, then opens B as sole drawer after discarding C", () => {
      let latestApi!: ReturnType<typeof useWindows>;
      let latestUnsaved!: ReturnType<typeof useUnsavedChanges>;

      renderWindowsApp(
        (api, unsaved) => {
          latestApi = api;
          latestUnsaved = unsaved;
          return null;
        },
        { initialWide: true },
      );

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02d-a" },
          title: "ノートA",
          initialForm: "drawer",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
      });

      fireEvent.change(screen.getByTestId("probe-input-r2-02d-a"), {
        target: { value: "Aの未保存内容" },
      });

      act(() => {
        latestApi.open({
          target: { kind: "note", id: "r2-02d-b" },
          title: "ノートB",
          renderContent: (props) => <ProbeContent contentProps={props} />,
        });
        latestApi.switchForm("note:r2-02d-a", "floating");
        latestApi.open({
          target: { kind: "note", id: "r2-02d-c" },
          title: "ノートC",
          renderContent: (props) => <ProbeContent contentProps={props} initialDirty />,
        });
      });

      expect(latestApi.pendingClose?.key).toBe("note:r2-02d-a");
      expect(latestUnsaved.dirtyIds.has(toWindowDirtyId("note:r2-02d-c"))).toBe(true);

      // A を破棄すると、未保存の C 自身の確認が新たに提示され、B はまだ入らない
      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));

      expect(latestApi.windows.some((w) => w.key === "note:r2-02d-a")).toBe(false);
      expect(latestApi.pendingClose?.key).toBe("note:r2-02d-c");
      const confirmForC = screen.getByTestId("window-close-confirm-dialog");
      expect(confirmForC).toBeInTheDocument();
      expect(confirmForC).toHaveTextContent("ノートC");
      expect(latestApi.windows.some((w) => w.key === "note:r2-02d-b")).toBe(false);
      expect(screen.queryByTestId("window-panel-note:r2-02d-b")).not.toBeInTheDocument();
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "note:r2-02d-c",
      ]);

      // 続けて C を破棄すると B が入り、ドロワーは B のみ 1 つになる
      fireEvent.click(screen.getByTestId("window-close-confirm-discard"));

      expect(latestApi.pendingClose).toBeNull();
      expect(screen.queryByTestId("window-close-confirm-dialog")).not.toBeInTheDocument();
      expect(latestApi.windows.some((w) => w.key === "note:r2-02d-c")).toBe(false);
      expect(latestApi.windows.filter((w) => w.form === "drawer").map((w) => w.key)).toEqual([
        "note:r2-02d-b",
      ]);
      expect(screen.getByTestId("window-drawer-header-note:r2-02d-b")).toBeInTheDocument();
    });
  });
});
