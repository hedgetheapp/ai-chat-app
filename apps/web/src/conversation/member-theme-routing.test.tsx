import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import { fetchMembers, fetchProjectMembers } from "./api";
import { InlineThread } from "./inline-thread";
import { MessageRow } from "./message-row";
import type { ConversationMember } from "./types";

// Keep the actual roster parsers, row, theme resolver and MemberIcon.
// Mock only unrelated UI / thread execution, with synthetic readonly rows.
const threadFixture = vi.hoisted(() => ({ rows: [] as ConversationDisplayRow[] }));
vi.mock("../board", () => ({ useOpenJobDetail: () => vi.fn() }));
vi.mock("../board/pane", () => ({ bindRow: vi.fn() }));
vi.mock("./job-status-bar", () => ({ JobStatusBar: () => null }));
vi.mock("./thinking-bar", () => ({ ThinkingBar: () => null }));
vi.mock("./thought-steps", () => ({ ThoughtSteps: () => null }));
vi.mock("./proposal-card", () => ({ ProposalCard: () => null }));
vi.mock("./composer", () => ({ ConversationComposer: () => null }));
vi.mock("./store", () => ({
  conversationSessionStore: { getThreadPosition: () => null, setThreadPosition: vi.fn() },
}));
vi.mock("./sync-tools", () => ({ SyncTools: () => null, useNoticeJump: () => vi.fn() }));
vi.mock("./sync-session", () => ({
  useConversationSyncSession: () => ({
    displayState: { rows: threadFixture.rows },
    jobSnapshots: [],
    completedNotices: [],
    hasLoadedOnce: true,
    hasCaughtUpToBoundary: true,
    syncError: null,
    isSyncing: false,
    lastFetchedAt: null,
    lastFetchedAtMs: null,
    syncNow: vi.fn(async () => true),
    onViewportScroll: vi.fn(),
    dismissCompletedNotice: vi.fn(),
  }),
}));

const stamp = "2026-12-24T00:00:00.000Z";
const rawMember = (color: unknown, id = "B") => ({
  id,
  name: "Seat " + id,
  role_title: "",
  icon_preset_id: null,
  is_archived: 0,
  ...(color === undefined ? {} : { theme_color: color }),
});
function message(
  id: string,
  sender: string | null,
  conversation = "main",
  senderType: ConfirmedMessage["sender_type"] = "ai_member",
): ConfirmedMessage {
  return {
    id,
    conversation_id: conversation,
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: senderType,
    sender_member_id: sender,
    content_md: "fixture",
    delivery_status: "completed",
    job_id: null,
    created_at: stamp,
    updated_at: stamp,
  };
}
function confirmed(msg: ConfirmedMessage): ConversationDisplayRow {
  return {
    kind: "confirmed",
    message_id: msg.id,
    message: msg,
    server_seq: msg.server_seq,
    display_category: "normal",
    has_body: true,
    local_outbox: null,
  };
}
function assertRowColor(root: HTMLElement, theme: string) {
  expect(root.style.getPropertyValue("--cv-member-ink")).toBe(`var(--color-member-${theme})`);
  expect(root.querySelector("[data-icon-kind]")).toHaveAttribute("data-member-theme", theme);
}
function assertRootColor(root: HTMLElement, theme: string) {
  expect(root.querySelector("[data-icon-kind]")).toHaveAttribute("data-member-theme", theme);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  threadFixture.rows = [];
});

const responseCases = [
  { label: "explicit rose", value: "rose", normalized: "rose", paint: "rose" },
  { label: "null", value: null, normalized: null, paint: "green" },
  { label: "omitted", value: undefined, normalized: undefined, paint: "green" },
  { label: "invalid CSS", value: "#C5221F", normalized: undefined, paint: "green" },
] as const;

for (const route of ["main", "project"] as const) {
  for (const scenario of responseCases) {
    it(`R1: ${route} roster ${scenario.label} reaches the actual message row and avatar`, async () => {
      const raw = rawMember(scenario.value);
      const fetchFn = vi.fn<typeof fetch>(async () =>
        Response.json(
          route === "main"
            ? { members: [raw] }
            : {
                assignments: [
                  { id: "a", project_id: "p", member_id: "B", is_active: 1, member: raw },
                ],
              },
        ),
      );
      const roster =
        route === "main"
          ? await fetchMembers(true, undefined, fetchFn)
          : (await fetchProjectMembers("p", undefined, fetchFn)).map(
              (assignment) => assignment.member,
            );
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
        method: "GET",
        credentials: "same-origin",
      });
      expect(roster[0]?.theme_color).toBe(scenario.normalized);
      const row = confirmed({
        ...message("row", "B"),
        project_id: route === "project" ? "p" : null,
      });
      render(
        <MessageRow
          stageOne
          row={row}
          allRows={[row]}
          jobsForOrigin={[]}
          membersById={new Map(roster.map((member) => [member.id, member]))}
          projects={[]}
          isMainConversation={route === "main"}
          viewProjectId={route === "project" ? "p" : null}
          isThread={false}
          isArchived={false}
          hasZeroEnabledProviders={false}
          hasCaughtUpToBoundary
          hasSyncError={false}
          frozenNowMs={null}
          onSyncNow={async () => true}
        />,
      );
      assertRowColor(screen.getByTestId("message-row-row"), scenario.paint);
    });
  }
}

it("R2: both a saved-color seat and an automatic seat keep the same color at thread root and message row", async () => {
  const roster: readonly ConversationMember[] = await fetchMembers(true, undefined, async () =>
    Response.json({ members: [rawMember("rose", "B"), rawMember(null, "C")] }),
  );
  const membersById = new Map(roster.map((seat) => [seat.id, seat]));
  for (const [id, paint] of [
    ["B", "rose"],
    ["C", "purple"],
  ] as const) {
    const root = message("root-" + id, id);
    const reply = message("reply-" + id, id, "thread-" + id);
    threadFixture.rows = [confirmed(reply)];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        Response.json({
          id: reply.conversation_id,
          scope_type: "thread",
          project_id: null,
          parent_conversation_id: "main",
          root_message_id: root.id,
          title: "fixture thread",
          reply_count: 1,
          last_server_seq: 1,
          last_turn_seq: 1,
          last_message_at: stamp,
          is_archived: 0,
          created_at: stamp,
          updated_at: stamp,
          project_status: null,
          project_is_archived: false,
        }),
      ),
    );
    const view = render(
      <InlineThread
        stageOne
        threadConversationId={reply.conversation_id}
        title="fixture thread"
        threadIsArchived={false}
        parentIsArchived={false}
        isMainConversation
        viewProjectId={null}
        rootMessage={root}
        membersById={membersById}
        candidateMembers={roster}
        projects={[]}
        hasZeroEnabledProviders={false}
        verifiedParent
        onClose={() => {}}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("inline-thread-" + reply.conversation_id)).toHaveAttribute(
        "data-thread-ready",
        "true",
      ),
    );
    assertRootColor(screen.getByTestId("thread-origin-" + root.id), paint);
    assertRowColor(screen.getByTestId("message-row-" + reply.id), paint);
    view.unmount();
  }
});

it("R2: an AI without identity is marked unknown; the self avatar is unchanged", () => {
  const mine = confirmed(message("mine", null, "main", "user"));
  const unknown = confirmed(message("unknown", null));
  const rows = [mine, unknown];
  render(
    <>
      {rows.map((row) => (
        <MessageRow
          key={row.message_id}
          stageOne
          row={row}
          allRows={rows}
          jobsForOrigin={[]}
          membersById={new Map()}
          projects={[]}
          isMainConversation
          viewProjectId={null}
          isThread={false}
          isArchived={false}
          hasZeroEnabledProviders={false}
          hasCaughtUpToBoundary
          hasSyncError={false}
          frozenNowMs={null}
          onSyncNow={async () => true}
        />
      ))}
    </>,
  );
  expect(
    screen.getByTestId("message-row-unknown").querySelector("[data-icon-kind]"),
  ).toHaveAttribute("data-member-theme", "unknown");
  const self = screen.getByTestId("message-row-mine");
  expect(self.style.getPropertyValue("--cv-member-ink")).toBe("");
  expect(self.querySelector(".cv-avatar")?.textContent).toBe("清");
});

it("applies validated HEX theme_color to message row ink and avatar in stageOne and legacy views", () => {
  const hex = "#1a73e8";
  const row = confirmed(message("hex-row", "B"));
  const memberWithTheme = (theme_color: unknown): ConversationMember => ({
    id: "B",
    name: "Seat B",
    role_title: "",
    icon_preset_id: null,
    is_archived: false,
    theme_color: theme_color as ConversationMember["theme_color"],
  });

  const renderRow = (theme_color: unknown, stageOne: boolean) =>
    render(
      <MessageRow
        stageOne={stageOne}
        row={row}
        allRows={[row]}
        jobsForOrigin={[]}
        membersById={new Map([["B", memberWithTheme(theme_color)]])}
        projects={[]}
        isMainConversation
        viewProjectId={null}
        isThread={false}
        isArchived={false}
        hasZeroEnabledProviders={false}
        hasCaughtUpToBoundary
        hasSyncError={false}
        frozenNowMs={null}
        onSyncNow={async () => true}
      />,
    );

  // stageOne view: valid HEX
  let view = renderRow(hex, true);
  let el = screen.getByTestId("message-row-hex-row");
  let icon = el.querySelector("[data-icon-kind]") as HTMLElement;
  expect(el.style.getPropertyValue("--cv-member-ink")).toBe(hex);
  expect(icon).toHaveAttribute("data-member-theme", hex);
  expect(icon.style.color).toBe("rgb(26, 115, 232)");
  expect(icon.style.backgroundColor).toBe("color-mix(in srgb, rgb(26, 115, 232) 7%, white 93%)");
  view.unmount();

  // legacy (non-stageOne) view: valid HEX
  view = renderRow(hex, false);
  el = screen.getByTestId("message-row-hex-row");
  icon = el.querySelector("[data-icon-kind]") as HTMLElement;
  expect(screen.getByText("Seat B").style.color).toBe("rgb(26, 115, 232)");
  expect(icon).toHaveAttribute("data-member-theme", hex);
  expect(icon.style.color).toBe("rgb(26, 115, 232)");
  expect(icon.style.backgroundColor).toBe("color-mix(in srgb, rgb(26, 115, 232) 7%, white 93%)");
  view.unmount();

  // invalid string must never reach style and falls back to automatic palette for B (green)
  for (const invalid of ["#fff", "red", "#123456; color: red"]) {
    view = renderRow(invalid, true);
    assertRowColor(screen.getByTestId("message-row-hex-row"), "green");
    view.unmount();
  }

  // palette and auto remain unchanged
  view = renderRow("rose", true);
  assertRowColor(screen.getByTestId("message-row-hex-row"), "rose");
  view.unmount();

  view = renderRow(null, true);
  assertRowColor(screen.getByTestId("message-row-hex-row"), "green");
  view.unmount();
});
