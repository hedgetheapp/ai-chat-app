import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CentralEditorControl } from "./document-detail-screen";
import type { CentralListSnapshot, NoteSelectionIntent } from "./document-list-screen";
import { NotesWorkspace } from "./notes-workspace";

const fixture = vi.hoisted(() => ({
  rows: [
    { id: "first", revision: 4 },
    { id: "second", revision: 5 },
  ] as CentralListSnapshot["rows"],
  generation: 1,
  busy: false,
  mounts: vi.fn(),
}));
vi.mock("./document-list-screen", () => ({
  DocumentList: ({
    project,
    selection,
  }: {
    project: string | null;
    selection: {
      selectedId: string | null;
      onSnapshot: (snapshot: CentralListSnapshot) => void;
      onSelect: (intent: NoteSelectionIntent) => void;
    };
  }) => {
    const sent = useRef(false);
    const snapshot = selection.onSnapshot;
    // biome-ignore lint/correctness/useExhaustiveDependencies: fixture はモジュールレベルの可変オブジェクトで、テスト側の書き換えを再送する意図で依存に含める
    useLayoutEffect(
      () => snapshot({ generation: fixture.generation, rows: fixture.rows }),
      [snapshot, fixture.generation, fixture.rows],
    );
    useEffect(() => {
      const first = fixture.rows?.[0];
      if (!sent.current && first) {
        sent.current = true;
        selection.onSelect({ ...first, project, reason: "initial" });
      }
    }, [project, selection]);
    return (
      <div>
        {fixture.rows?.map((row) => (
          <button
            type="button"
            key={row.id}
            onClick={() =>
              selection.onSelect({
                ...row,
                project,
                reason: "row",
              })
            }
          >
            {row.id}
          </button>
        ))}
      </div>
    );
  },
}));
vi.mock("./document-detail-screen", () => ({
  DocumentDetail: ({
    id,
    registerCentralControl,
    readScope,
  }: {
    id: string;
    registerCentralControl: (id: string, control: CentralEditorControl | null) => void;
    readScope: {
      displayAllowed: boolean;
      active: boolean;
      project: string | null;
      minimumRevision: number;
    };
  }) => {
    const [value, setValue] = useState(id);
    const [pending, setPending] = useState<(() => boolean) | null>(null);
    const changed = value !== id;
    useEffect(() => {
      fixture.mounts(id);
    }, [id]);
    useLayoutEffect(() => {
      const canReplace = () => !changed && !fixture.busy;
      registerCentralControl(id, {
        canReplace,
        canMove: canReplace,
        requestLeave: (proceed) => {
          if (fixture.busy) return false;
          if (!changed) return proceed();
          setPending(() => proceed);
          return true;
        },
      });
    });
    useLayoutEffect(() => () => registerCentralControl(id, null), [id, registerCentralControl]);
    return readScope.displayAllowed ? (
      <div>
        <textarea
          aria-label={"editor " + id}
          value={value}
          readOnly={!readScope.active}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        {pending && (
          <button
            type="button"
            onClick={() => {
              if (pending()) setValue(id);
              setPending(null);
            }}
          >
            離脱確定
          </button>
        )}
      </div>
    ) : null;
  },
}));

const scope = { project: "fixture-project", conversation: "fixture-conversation", locked: false };
beforeEach(() => {
  fixture.rows = [
    { id: "first", revision: 4 },
    { id: "second", revision: 5 },
  ];
  fixture.generation = 1;
  fixture.busy = false;
  fixture.mounts.mockClear();
});
afterEach(cleanup);

function input(id: string) {
  return screen.getByLabelText("editor " + id) as HTMLTextAreaElement;
}
function shell(container: HTMLElement) {
  const node = container.querySelector(".central-notes");
  if (!node) throw new Error("missing central shell");
  return node;
}

describe("central workspace with artificial list and editor ownership fixtures", () => {
  it("uses the first list intent and switches in place while retaining the visited editor", async () => {
    render(<NotesWorkspace scope={scope} />);
    await waitFor(() => expect(input("first")).toBeTruthy());
    const before = input("first");
    fireEvent.click(screen.getByRole("button", { name: "second" }));
    expect(input("second").value).toBe("second");
    expect(input("first")).toBe(before);
    expect(input("first").closest("[hidden]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "first" }));
    expect(input("first")).toBe(before);
  });
  it("does not replace a dirty or busy editor without the existing control's confirmation", async () => {
    render(<NotesWorkspace scope={scope} />);
    await waitFor(() => expect(input("first")).toBeTruthy());
    fireEvent.change(input("first"), { target: { value: "draft" } });
    fixture.busy = true;
    fireEvent.click(screen.getByRole("button", { name: "second" }));
    expect(screen.queryByLabelText("editor second")).toBeNull();
    expect(input("first").value).toBe("draft");
    fixture.busy = false;
    fireEvent.click(screen.getByRole("button", { name: "second" }));
    expect(screen.queryByLabelText("editor second")).toBeNull();
    fireEvent.click(screen.getByText("離脱確定"));
    expect(input("second").value).toBe("second");
  });
  it("keeps the same DOM and value on wide collapse and narrow list return", async () => {
    const { container } = render(<NotesWorkspace scope={scope} />);
    await waitFor(() => expect(input("first")).toBeTruthy());
    const before = input("first");
    fireEvent.change(before, { target: { value: "draft" } });
    const wide = container.querySelector(".central-notes-wide-toggle");
    const narrow = container.querySelector(".central-notes-narrow-toggle");
    if (!wide || !narrow) throw new Error("missing layout buttons");
    fireEvent.click(wide);
    expect(shell(container).getAttribute("data-wide-list")).toBe("closed");
    fireEvent.click(wide);
    fireEvent.click(screen.getByRole("button", { name: "first" }));
    expect(shell(container).getAttribute("data-narrow-pane")).toBe("editor");
    fireEvent.click(narrow);
    expect(shell(container).getAttribute("data-narrow-pane")).toBe("list");
    fireEvent.click(narrow);
    expect(input("first")).toBe(before);
    expect(input("first").value).toBe("draft");
  });
  it("withdraws editor content on unknown list and removes old scope on scope loss", async () => {
    const { rerender } = render(<NotesWorkspace scope={scope} />);
    await waitFor(() => expect(input("first")).toBeTruthy());
    fireEvent.change(input("first"), { target: { value: "draft" } });
    fixture.generation = 2;
    fixture.rows = null;
    rerender(<NotesWorkspace scope={scope} />);
    expect(screen.queryByLabelText("editor first")).toBeNull();
    fixture.generation = 3;
    fixture.rows = [{ id: "first", revision: 4 }];
    rerender(<NotesWorkspace scope={scope} />);
    expect(input("first").value).toBe("draft");
    rerender(<NotesWorkspace scope={null} />);
    expect(screen.queryByLabelText("editor first")).toBeNull();
  });
});
