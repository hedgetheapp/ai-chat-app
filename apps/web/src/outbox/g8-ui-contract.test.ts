import { expect, it } from "vitest";
import screen from "../conversation/screens.tsx?raw";
import authBand from "../frame/auth-paused-banner.tsx?raw";
import projects from "../frame/project-switcher.tsx?raw";
import appFrame from "../frame/v2/app-frame.tsx?raw";
import disable from "../settings/disable-screen.tsx?raw";
import roleForm from "../settings/member-form.tsx?raw";
import members from "../settings/members-screen.tsx?raw";
import acked from "./outbox-acked-section.tsx?raw";
import row from "./outbox-entry-row.tsx?raw";
import outbox from "./outbox-screen.tsx?raw";

// Structural checks on the changed view contracts; browser computed-style,
// focus and event sequencing still need integration tests.
it("F-13 and F-15–18 show a standalone confirmation and one card per member", () => {
  expect(disable).toContain('testId="screen-s4" standalone');
  expect(roleForm).toContain('aria-label="役割"');
  expect(members).toContain("headerAction=");
  expect(members).toContain("＋ 新規メンバー");
  expect(members).toContain("登録メンバー");
  expect(members).toContain("Lv・EXP・戦歴を維持");
  expect(members).toContain("rounded-[12px] border border-border bg-surface p-4");
});
it("F-19 and F-23 retain the navigation contract while moving the entry and breakpoint", () => {
  expect(screen).not.toContain('{ id: "members", label: "メンバー編成" }');
  expect(screen).not.toContain('selectTab("members")');
  // Integration: the members entry still lives in the header (MemberStack
  // onCompose), but the tab switch is keyed by the route projectId instead of
  // the selection-state currentProjectId — the U-11 R1 fix (review-approved
  // in job-20261226-124735-d2d5) so a just-navigated screen never acts on the
  // previous project. Same navigation contract, route-keyed target.
  expect(appFrame).toContain('setActiveTab(projectId, "members")');
  expect(screen).toContain("<ProjectMembersScreen");
  expect(projects).toContain('matchMedia("(min-width: 960px)")');
  expect(projects).toContain("min-[960px]:hidden");
});
it("F-26–33 preserve outbox uncertainty and display compact presentation", () => {
  expect(outbox).toContain("未達の投稿はありません。");
  expect(outbox).not.toContain(
    "通信断やエラーで送信が完了していないメッセージがここに表示されます",
  );
  expect(outbox).toContain("snapshot.pendingAckCommitCount === 0");
  expect(authBand).toContain("認証が期限切れのため送信を停止しています（未達 0件）");
  // Integration: the banner wording follows G2's A19 contract (loading and
  // unavailable counts stay distinct) instead of G8's single fixed phrase.
  expect(authBand).toContain('pendingCount.status === "loading" ? "確認中" : "取得不可"');
  // Integration: G2's banner checks unsaved changes at click time via
  // hasUnsavedChangesNow() instead of G8's snapshot boolean; same contract.
  expect(authBand).toContain("if (hasUnsavedChangesNow())");
  expect(row).toContain("認証停止中の修正再送・取消はできません");
  // Integration: biome formatting splits the title ternary across lines;
  // the pinned contract is the condition and both title strings.
  expect(row).toContain(
    'cancelDialog?.openedUntriedQueued ? "メッセージの取り消し" : "端末側メッセージの破棄"',
  );
  expect(row).toContain("rounded-[12px] border border-border bg-surface");
  expect(row).toContain("formatAttemptCountText(entry)");
  expect(acked).toContain("最近受付済み（{ackedEntries.length}）");
  expect(acked).toContain("isValidSaveAck(entry.save_ack, entry.message_id)");
  expect(acked).toContain("サーバー永続化完了");
  expect(acked).toContain("確定一覧との照合未完了");
});
