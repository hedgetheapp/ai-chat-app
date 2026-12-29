import { describe, expect, it, vi } from "vitest";
import type { PendingThreadBinding } from "./pending-thread-local";
import { type BoundThread, PendingThreadSlot } from "./pending-thread-slot";

const binding = (): PendingThreadBinding => ({
  owner: Symbol(),
  surface: Symbol(),
  activation: Symbol(),
  parentId: "parent",
  projectId: "project",
  rootMessageId: "root",
  rootMemberId: "origin",
  path: "/project",
});
const real: BoundThread = { id: "server-id", title: "確定", archived: false };
function start() {
  const slot = new PendingThreadSlot(),
    b = binding();
  slot.attach(b.owner);
  const p = {
    eligible: vi.fn(() => true),
    create: vi.fn(async () => real),
    refused: vi.fn(() => false),
    remember: vi.fn(),
    lock: vi.fn(() => vi.fn()),
    enqueue: vi.fn(
      async (
        _id: string,
        _s: string,
        _m: string,
      ): Promise<{ ok: true } | { ok: false; message: string }> => ({
        ok: true,
      }),
    ),
    markUnknown: vi.fn(),
    complete: vi.fn(),
  };
  const draft = () => {
    expect(
      slot.update(slot.get()!, {
        content: "本文",
        recipientMemberIds: ["member"],
      }),
    ).toBe(true);
  };
  expect(slot.open(b, true)).toBe(true);
  return { slot, b, p, draft };
}
describe("最初の1通の作成境界", () => {
  it("選択はローカル、未送信で閉じても作成しない", () => {
    const { slot, p } = start();
    expect(slot.get()?.real).toBeNull();
    expect(slot.close(true)).toBe(true);
    expect(slot.get()).toBeNull();
    expect(p.create).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
  });
  it("入力と所有権は親ガード・別画面に勝手に奪われない", () => {
    const { slot, b, draft, p } = start();
    draft();
    expect(slot.close(true)).toBe(false);
    expect(slot.close(false)).toBe(false);
    const old = slot.get()!,
      other = {
        ...b,
        owner: Symbol(),
        surface: Symbol(),
        activation: Symbol(),
      };
    slot.attach(other.owner);
    expect(slot.adopt(old, other)).toBe(false);
    expect(slot.open(other, true)).toBe(false);
    expect(slot.get()).toBe(old);
    expect(slot.dirty()).toBe(true);
    slot.detach(b.owner);
    expect(slot.adopt(old, other)).toBe(true);
    expect(slot.get()?.local.draft.content).toBe("本文");
    expect(slot.update(old, { content: "late" })).toBe(false);
    expect(p.create).not.toHaveBeenCalled();
  });
  it("二重 submit でも初回だけ作成し、入口と送信先が同じ実ID", async () => {
    const { slot, draft, p } = start();
    draft();
    let finish!: (r: BoundThread) => void;
    p.create.mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    const s = slot.get()!,
      one = slot.send(s, p);
    await slot.send(s, p);
    expect(slot.close(true)).toBe(false);
    expect(p.enqueue).not.toHaveBeenCalled();
    finish(real);
    await one;
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(p.remember).toHaveBeenCalledWith(real);
    expect(p.enqueue).toHaveBeenCalledExactlyOnceWith(real.id, "本文", "member");
    expect(p.complete).toHaveBeenCalledWith(real);
    expect(slot.get()).toBeNull();
  });
  it("保存拒否は入力保持、同一IDへ再試行", async () => {
    const { slot, draft, p } = start();
    draft();
    p.enqueue.mockResolvedValueOnce({ ok: false, message: "保存拒否" });
    await slot.send(slot.get()!, p);
    expect(slot.get()?.real?.id).toBe(real.id);
    expect(slot.get()?.local.draft.content).toBe("本文");
    await slot.send(slot.get()!, p);
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(p.enqueue.mock.calls.map((c) => c[0])).toEqual([real.id, real.id]);
  });
  it("作成結果不明を保存失敗扱いにせず、閉じて同じ分岐を作り直さない", async () => {
    const { slot, b, draft, p } = start();
    draft();
    p.create.mockRejectedValueOnce(Error("response lost"));
    await slot.send(slot.get()!, p);
    expect(slot.get()?.phase).toBe("unknown-create");
    await slot.send(slot.get()!, p);
    expect(p.create).toHaveBeenCalledTimes(1);
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(slot.discard(slot.get()!)).toBe(true);
    expect(slot.open({ ...b, activation: Symbol() }, true)).toBe(false);
  });
  it("保存結果不明を実IDに記録、編集や再送は不可", async () => {
    const { slot, draft, p } = start();
    draft();
    p.enqueue.mockRejectedValueOnce(Error("unknown"));
    await slot.send(slot.get()!, p);
    expect(slot.get()?.phase).toBe("unknown-save");
    expect(p.markUnknown).toHaveBeenCalledWith(real.id);
    expect(slot.update(slot.get()!, { content: "x" })).toBe(false);
    await slot.send(slot.get()!, p);
    expect(p.enqueue).toHaveBeenCalledTimes(1);
  });
  it("作成待ち中に所有・送信条件が変わったら入口だけ保持、送信しない", async () => {
    const { slot, draft, p } = start();
    draft();
    p.eligible.mockReturnValueOnce(true).mockReturnValue(false);
    await slot.send(slot.get()!, p);
    expect(p.remember).toHaveBeenCalledWith(real);
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(slot.get()?.real).toEqual(real);
    expect(slot.dirty()).toBe(true);
  });
});
