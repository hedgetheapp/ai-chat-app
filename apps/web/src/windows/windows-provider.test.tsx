import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UnsavedChangesProvider,
  useRegisterUnsavedChanges,
} from "../frame/unsaved-changes-context";
import { WINDOWS_STORAGE_KEY } from "./storage";
import type { WindowContentProps, WindowSaveHandler } from "./types";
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

interface TestHarnessProps {
  readonly controls: (api: ReturnType<typeof useWindows>) => React.ReactNode;
}

function TestHarness({ controls }: TestHarnessProps) {
  const api = useWindows();
  return (
    <div>
      <div data-testid="controls">{controls(api)}</div>
      <WindowHost />
    </div>
  );
}

function renderWindowsApp(
  controls: (api: ReturnType<typeof useWindows>) => React.ReactNode,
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
});
