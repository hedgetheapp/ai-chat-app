import { afterEach, expect, it, vi } from "vitest";
import { observeProposalCommit, subscribeProposalArrival } from "./proposal-arrival";

const payload = JSON.stringify({
  target_date: "2026-12-17",
  base_list_version: 0,
  add_user_tasks: [{ item_key: "add", title: "案" }],
  reorder_user_tasks: [],
  delegate_ai_tasks: [],
  link_documents: [],
});
const message = (id: string, seq: number) => ({
  id,
  conversation_id: "c",
  server_seq: seq,
  sender_type: "ai_member",
  delivery_status: "completed",
  structured_actions_json: payload,
});

afterEach(() => vi.unstubAllGlobals());

it("observes only eligible new rows; never drafts or old turn probes", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  const receive = vi.fn(),
    stop = subscribeProposalArrival(receive);
  try {
    observeProposalCommit(
      "c",
      [
        message("history", 1),
        { ...message("pending", 2), delivery_status: "accepted" },
        { ...message("user", 3), sender_type: "user" },
        { ...message("other", 4), conversation_id: "d" },
        message("unsupported-future-seq", 6),
        message("new", 5),
      ],
      1,
      5,
      100,
    );
    observeProposalCommit("c", [message("new", 5)], 4, 5, 101);
    const receipt = { conversation_id: "c", proposal_id: "new", at: 100 };
    expect(receive).toHaveBeenCalledExactlyOnceWith(receipt);
    expect(JSON.parse(storage.get("t25:proposal-arrived") ?? "null")).toEqual(receipt);
  } finally {
    stop();
  }
});
it("storage refusal or a throwing view subscriber cannot fail the read-side observer", () => {
  vi.stubGlobal("sessionStorage", {
    getItem: () => {
      throw new Error("Not allowed");
    },
  });
  const receive = vi.fn();
  const a = subscribeProposalArrival(() => {
    throw new Error("view closed");
  });
  const b = subscribeProposalArrival(receive);
  try {
    observeProposalCommit("c", [message("volatile", 4)], 3, 4, 102);
    expect(receive).toHaveBeenCalledExactlyOnceWith({
      conversation_id: "c",
      proposal_id: "volatile",
      at: 102,
    });
  } finally {
    a();
    b();
  }
});
