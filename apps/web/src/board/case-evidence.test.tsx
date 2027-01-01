import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { readCaseEvidence } from "./case-evidence-api";
import { CaseEvidenceCard } from "./case-evidence-card";
import { parseBoard, sectionKeys } from "./types";

const stamp = "2026-01-01T00:00:00Z";
const id = "case-01";
function board(revision: number, section: "awaiting_action" | "working" = "awaiting_action") {
  const row = {
    card_type: "case",
    card_key: id,
    member_id: "m",
    member_name: "Example",
    project_id: "p",
    project_name: "Example",
    section,
    group: section,
    title: "案件例",
    status: section,
    status_label: "状態",
    conversation_id: null,
    created_at: stamp,
    updated_at: stamp,
    linked_tasks: [],
    related_notes: [],
    case_info: {
      waiting_on: section === "working" ? "member" : "self",
      condition_kind: "wait",
      condition_text: "確認",
      job_id: null,
      revision,
    },
  };
  return {
    project: { id: "@all", name: "Example", status: "active" },
    columns: [],
    generated_at: stamp,
    action_required_total: section === "working" ? 0 : 1,
    sections: sectionKeys.map((s) => ({ section: s, cards: s === section ? [row] : [] })),
  };
}
function pack(round = 1) {
  return {
    case_id: id,
    id: "e" + round,
    task_id: "T-01",
    head_sha: "a".repeat(40),
    round,
    pr_number: 7,
    ci_status: "green",
    verdict: "PASS",
    summary_lines: ["要点" + round, "補足"],
    created_at: stamp,
    updated_at: stamp,
    evidence_ref: "https://drive.google.com/file/d/example/view",
  };
}

function mount(section: "awaiting_action" | "working" = "awaiting_action") {
  const row = parseBoard(board(3, section)).sections!.flatMap((s) => s.cards)[0]!;
  const announce = vi.fn();
  render(
    <CaseEvidenceCard card={row} scope="@all" stale={false} refresh={vi.fn()} announce={announce}>
      <span>従来のカード</span>
    </CaseEvidenceCard>,
  );
  return announce;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  ["承認", "approve"],
  ["差し戻す", "reject"],
] as const)(
  "%s sends one case decision with the version shown, then reconciles the board",
  async (label, decision) => {
    let finish!: (res: Response) => void;
    const send = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/v1/cases/case-01/evidences")
          return Response.json({ evidences: [pack()] });
        if (path === "/api/v1/cases/case-01/decide") {
          expect(init?.method).toBe("POST");
          expect(JSON.parse(String(init?.body))).toEqual({ decision, revision: 3 });
          return send();
        }
        if (path === "/api/v1/board") return Response.json(board(4, "working"));
        throw Error("unexpected path");
      }),
    );
    mount();
    const button = await screen.findByRole("button", { name: label });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledTimes(1);
    finish(new Response(null, { status: 204 }));
    await screen.findByText("実行中");
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  },
);

test("409 re-reads both evidence and case, shows the update and never resubmits automatically", async () => {
  let gets = 0;
  const revisions: number[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path.endsWith("/evidences")) return Response.json({ evidences: [pack(++gets)] });
    if (path.endsWith("/decide")) {
      revisions.push(JSON.parse(String(init?.body)).revision);
      return new Response(null, { status: 409 });
    }
    return Response.json(board(4));
  });
  const announce = mount();
  fireEvent.click(await screen.findByRole("button", { name: "承認" }));
  await screen.findByText("要点2");
  expect(announce).toHaveBeenCalledWith("最新の状態に更新しました");
  expect(revisions).toEqual([3]);
  fireEvent.click(screen.getByRole("button", { name: "差し戻す" }));
  await waitFor(() => expect(revisions).toEqual([3, 4]));
  await screen.findByText("再取得できませんでした。", { exact: false });
});

test("opens the latest round, lists metadata and summary, omits absent links", async () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
  vi.stubGlobal("fetch", async () =>
    Response.json({
      evidences: [pack(), { ...pack(3), evidence_ref: null, summary_lines: ["最新", "二行目"] }],
    }),
  );
  mount();
  fireEvent.click(await screen.findByRole("button", { name: /詳細/ }));
  const panel = within(screen.getByRole("dialog", { name: "証拠詳細" }));
  for (const value of [
    "最新",
    "二行目",
    "T-01",
    "#7 · R3",
    "a".repeat(40),
    "PASS · CI 緑",
    "rev.3",
  ])
    expect(panel.getByText(value)).toBeTruthy();
  expect(panel.getAllByRole("listitem")).toHaveLength(2);
  expect(panel.queryByRole("link")).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "閉じる" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a pack for another case is not actionable", async () => {
  vi.stubGlobal("fetch", async () => Response.json([{ ...pack(), case_id: "different" }]));
  await expect(readCaseEvidence(id, new AbortController().signal)).rejects.toThrow();
});
