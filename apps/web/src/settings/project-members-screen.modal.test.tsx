import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxProvider } from "../frame";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";
import { ProjectMembersScreen } from "./project-members-screen";

const dialogProto = HTMLDialogElement.prototype;
const savedShow = Object.getOwnPropertyDescriptor(dialogProto, "showModal");
const savedClose = Object.getOwnPropertyDescriptor(dialogProto, "close");
const dialogReturnFocus = new WeakMap<HTMLDialogElement, HTMLElement | null>();

function reset(prop: string, descriptor: PropertyDescriptor | undefined, obj: object) {
  if (descriptor) Object.defineProperty(obj, prop, descriptor);
  else Reflect.deleteProperty(obj, prop);
}

function createOutboxEngineDouble(
  pendingState: PendingCountState = { available: true, count: 0 },
): OutboxEngine {
  const snapshot: OutboxSnapshot = {
    snapshotSeq: 1,
    updatedAt: 0,
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: true,
    readOnly: false,
    pendingAckCommitCount: 0,
    meta: {
      key: "state",
      next_enqueue_seq: 1,
      auth_paused: false,
      auth_generation: 0,
      logged_out: false,
      rate_limit_until: null,
      prolonged_failure_paused: false,
      prolonged_failure_paused_at: null,
      prolonged_failure_entry_id: null,
      schema_version: 1,
      initialized_at: 0,
    },
    entries: [],
  };

  return {
    getSnapshot: () => snapshot,
    getPendingCount: () => pendingState,
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    notifyReloginSuccess: vi.fn(async () => true),
    notifyLogout: vi.fn(async () => true),
  } as unknown as OutboxEngine;
}

function mockProjectMemberApis() {
  const stamp = "2026-12-26T00:00:00.000Z";
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes("/api/v1/projects/proj-1/members")) {
      return Response.json({ assignments: [] });
    }
    if (url.includes("/api/v1/members")) {
      return Response.json({ members: [] });
    }
    if (url.includes("/api/v1/providers")) {
      return Response.json({
        providers: [
          {
            id: "prov-1",
            provider_key: "codex-cli",
            display_name: "Codex CLI",
            adapter_type: "codex_cli",
            is_enabled: 1,
            supports_model_selection: 0,
            supports_effort_selection: 0,
            supports_custom_prompt: 0,
            supports_usage_reporting: 0,
            supports_server_session: 0,
            supports_file_injection: 0,
            supports_streaming: 0,
            observed_model_only: 0,
            updated_at: stamp,
            member_count: 0,
            models: [],
            jobs: { queued: 0, running: 0 },
          },
        ],
      });
    }

    return new Response("Not Found", { status: 404 });
  });
}

function Harness({ engine }: { engine: OutboxEngine }) {
  const [open, setOpen] = useState(false);
  return (
    <OutboxProvider engine={engine}>
      <button type="button" onClick={() => setOpen(true)}>
        メンバー編成を開く
      </button>
      {open && (
        <ProjectMembersScreen
          projectId="proj-1"
          projectName="テスト案件"
          isArchived={false}
          onClose={() => setOpen(false)}
        />
      )}
    </OutboxProvider>
  );
}

describe("ProjectMembersScreen modal behavior", () => {
  let showModalSpy: ReturnType<typeof vi.fn>;
  let closeSpy: ReturnType<typeof vi.fn>;
  let closeConnectedStates: boolean[];

  beforeEach(() => {
    closeConnectedStates = [];
    showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialogReturnFocus.set(this, opener);
      this.setAttribute("open", "");
      const focusable = this.querySelector<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable) focusable.focus();
      else this.focus();
    });
    closeSpy = vi.fn(function (this: HTMLDialogElement) {
      const connected = this.isConnected;
      closeConnectedStates.push(connected);
      this.removeAttribute("open");
      const opener = dialogReturnFocus.get(this);
      dialogReturnFocus.delete(this);
      if (connected && opener?.isConnected) opener.focus();
    });

    Object.defineProperty(dialogProto, "showModal", {
      configurable: true,
      value: showModalSpy,
    });
    Object.defineProperty(dialogProto, "close", {
      configurable: true,
      value: closeSpy,
    });
  });

  afterEach(() => {
    cleanup();
    reset("showModal", savedShow, dialogProto);
    reset("close", savedClose, dialogProto);
    vi.restoreAllMocks();
  });

  it("opens as a native modal dialog labeled by its heading, moves focus inside, ignores Escape, and restores focus on close", async () => {
    mockProjectMemberApis();
    const engine = createOutboxEngineDouble();
    render(<Harness engine={engine} />);

    const opener = screen.getByRole("button", { name: "メンバー編成を開く" });
    opener.focus();
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "テスト案件のメンバー編成" });
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("data-testid", "screen-s6");
    expect(showModalSpy).toHaveBeenCalledTimes(1);
    expect(showModalSpy.mock.instances[0]).toBe(dialog);

    const headingId = dialog.getAttribute("aria-labelledby");
    expect(headingId).toBeTruthy();
    const heading = document.getElementById(headingId ?? "");
    expect(heading).toHaveTextContent("テスト案件のメンバー編成");

    expect(dialog.contains(document.activeElement)).toBe(true);

    const cancelEvent = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(screen.getByTestId("screen-s6")).toBe(dialog);
    expect(closeSpy).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "完了" }));

    await waitFor(() => {
      expect(screen.queryByTestId("screen-s6")).not.toBeInTheDocument();
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    expect(closeConnectedStates).toEqual([true]);
  });
});
