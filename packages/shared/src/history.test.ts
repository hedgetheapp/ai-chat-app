import { describe, expect, it } from "vitest";
import {
  computeBaseHistoryFingerprint,
  computeHistoryCutoffServerSeq,
  computeHistoryFingerprint,
  defaultWebCryptoSha256Hex,
  EMPTY_HISTORY_FINGERPRINT,
  extendHistoryFingerprint,
  type HistoryMessage,
  isHistoryEligible,
  selectBaseHistoryMessages,
  selectConfirmedHistoryMessages,
} from "./index.js";

function msg(overrides: Partial<HistoryMessage> & Pick<HistoryMessage, "id">): HistoryMessage {
  return {
    turn_seq: 1,
    server_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    delivery_status: "accepted",
    content_md: "hello",
    ...overrides,
  };
}

describe("history_eligible and ordered history fingerprint", () => {
  it("evaluates history_eligible truth table identically to architecture §2.3 #3", () => {
    expect(isHistoryEligible({ sender_type: "user", delivery_status: "accepted" })).toBe(true);
    expect(isHistoryEligible({ sender_type: "user", delivery_status: "completed" })).toBe(false);
    expect(isHistoryEligible({ sender_type: "user", delivery_status: "cancelled" })).toBe(false);
    expect(isHistoryEligible({ sender_type: "user", delivery_status: "failed" })).toBe(false);

    expect(isHistoryEligible({ sender_type: "ai_member", delivery_status: "completed" })).toBe(
      true,
    );
    expect(isHistoryEligible({ sender_type: "ai_member", delivery_status: "accepted" })).toBe(
      false,
    );
    expect(isHistoryEligible({ sender_type: "ai_member", delivery_status: "cancelled" })).toBe(
      false,
    );
    expect(isHistoryEligible({ sender_type: "ai_member", delivery_status: "failed" })).toBe(false);

    expect(isHistoryEligible({ sender_type: "system", delivery_status: "accepted" })).toBe(false);
    expect(isHistoryEligible({ sender_type: "system", delivery_status: "completed" })).toBe(false);
    expect(isHistoryEligible({ sender_type: "system", delivery_status: "cancelled" })).toBe(false);
    expect(isHistoryEligible({ sender_type: "system", delivery_status: "failed" })).toBe(false);
  });

  it("computes real SHA-256 via Web Crypto and returns empty fingerprint for 0 messages", async () => {
    expect(await defaultWebCryptoSha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await defaultWebCryptoSha256Hex("日本語😀")).toBe(
      "94817f31083740f98f4b518e6989116e8aa08d8c6b76966abc057cc495564a17",
    );

    const emptyFp = await computeHistoryFingerprint([]);
    expect(emptyFp).toBe(EMPTY_HISTORY_FINGERPRINT);
    expect(emptyFp).toBe("");
  });

  it("matches incremental extendHistoryFingerprint with full computeHistoryFingerprint", async () => {
    const user1 = msg({ id: "m1", turn_seq: 1, server_seq: 1, content_md: "こんにちは" });
    const ai1 = msg({
      id: "m2",
      turn_seq: 1,
      server_seq: 2,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "completed",
      content_md: "了解しました",
    });

    const fullFp = await computeHistoryFingerprint([user1, ai1]);
    expect(fullFp).toMatch(/^[0-9a-f]{64}$/);

    const incrementalFp = await extendHistoryFingerprint(EMPTY_HISTORY_FINGERPRINT, [user1, ai1]);
    expect(incrementalFp).toBe(fullFp);

    const step1 = await extendHistoryFingerprint(EMPTY_HISTORY_FINGERPRINT, [user1]);
    const step2 = await extendHistoryFingerprint(step1, [ai1]);
    expect(step2).toBe(fullFp);
  });

  it("detects order swaps and single-field mutations", async () => {
    const m1 = msg({ id: "m1", turn_seq: 1, server_seq: 1, content_md: "first" });
    const m2 = msg({
      id: "m2",
      turn_seq: 1,
      server_seq: 2,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "completed",
      content_md: "second",
    });

    const fp12 = await computeHistoryFingerprint([m1, m2]);
    const fp21 = await computeHistoryFingerprint([m2, m1]);
    expect(fp12).not.toBe(fp21);

    const fpChangedContent = await computeHistoryFingerprint([
      m1,
      { ...m2, content_md: "second!" },
    ]);
    const fpChangedMember = await computeHistoryFingerprint([
      m1,
      { ...m2, sender_member_id: "member-b" },
    ]);
    const fpChangedTurn = await computeHistoryFingerprint([m1, { ...m2, turn_seq: 2 }]);

    expect(fpChangedContent).not.toBe(fp12);
    expect(fpChangedMember).not.toBe(fp12);
    expect(fpChangedTurn).not.toBe(fp12);
  });

  it("B12 C-01: detects missing sibling reply from simultaneous mention regardless of commit order", async () => {
    const user1 = msg({
      id: "u1",
      turn_seq: 1,
      server_seq: 1,
      content_md: "@A @B レビューして",
    });
    const user2 = msg({
      id: "u2",
      turn_seq: 2,
      server_seq: 4,
      content_md: "@A 続きをお願い",
    });

    // Case 1: B commits first (server_seq=2), then A commits (server_seq=3)
    const aiBFirst = msg({
      id: "b1",
      turn_seq: 1,
      server_seq: 2,
      sender_type: "ai_member",
      sender_member_id: "member-b",
      delivery_status: "completed",
      content_md: "Bの回答",
    });
    const aiASecond = msg({
      id: "a1",
      turn_seq: 1,
      server_seq: 3,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "completed",
      content_md: "Aの回答",
    });

    // A only ever received base (empty) + u1 + its own reply a1
    const aSyncedFpOrderBA = await extendHistoryFingerprint(EMPTY_HISTORY_FINGERPRINT, [
      user1,
      aiASecond,
    ]);

    const convBA = [user1, aiBFirst, aiASecond, user2];
    const cutoffBA = computeHistoryCutoffServerSeq(convBA, 2);
    expect(cutoffBA).toBe(3);
    const turn2BaseFpBA = await computeBaseHistoryFingerprint(convBA, 2, cutoffBA);
    // A's synced fingerprint MUST NOT match D1's base fingerprint (which contains B's reply)
    expect(aSyncedFpOrderBA).not.toBe(turn2BaseFpBA);

    // Case 2: A commits first (server_seq=2), then B commits (server_seq=3)
    const aiAFirst = { ...aiASecond, server_seq: 2 };
    const aiBSecond = { ...aiBFirst, server_seq: 3 };
    const aSyncedFpOrderAB = await extendHistoryFingerprint(EMPTY_HISTORY_FINGERPRINT, [
      user1,
      aiAFirst,
    ]);
    const convAB = [user1, aiAFirst, aiBSecond, user2];
    const cutoffAB = computeHistoryCutoffServerSeq(convAB, 2);
    expect(cutoffAB).toBe(3);
    const turn2BaseFpAB = await computeBaseHistoryFingerprint(convAB, 2, cutoffAB);

    expect(aSyncedFpOrderAB).not.toBe(turn2BaseFpAB);
    // Also B->A and A->B commit orders produce distinct D1 fingerprints
    expect(turn2BaseFpBA).not.toBe(turn2BaseFpAB);

    // Control case: only A replied in turn 1 -> synced fingerprint DOES match turn 2 base fingerprint
    const convOnlyA = [user1, aiAFirst, { ...user2, server_seq: 3 }];
    const cutoffOnlyA = computeHistoryCutoffServerSeq(convOnlyA, 2);
    expect(cutoffOnlyA).toBe(2);
    const turn2BaseFpOnlyA = await computeBaseHistoryFingerprint(convOnlyA, 2, cutoffOnlyA);
    expect(aSyncedFpOrderAB).toBe(turn2BaseFpOnlyA);
  });

  it("B12 C-02: consistently includes unanswered accepted user posts and excludes cancelled/failed/system rows across cutoff, selection, and fingerprint", async () => {
    const user1 = msg({ id: "u1", turn_seq: 1, server_seq: 1, content_md: "ターン1" });
    const ai1 = msg({
      id: "a1",
      turn_seq: 1,
      server_seq: 2,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "completed",
      content_md: "ターン1の完了応答",
    });
    // Turn 2: user posted, job was manually cancelled with partial output + system arrival notice
    const user2Unanswered = msg({
      id: "u2",
      turn_seq: 2,
      server_seq: 3,
      sender_type: "user",
      delivery_status: "accepted",
      content_md: "ターン2（中断された投稿）",
    });
    const ai2CancelledPartial = msg({
      id: "a2-cancelled",
      turn_seq: 2,
      server_seq: 4,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "cancelled",
      content_md: "途中まで出力",
    });
    const sys2Notice = msg({
      id: "sys2",
      turn_seq: 2,
      server_seq: 5,
      sender_type: "system",
      delivery_status: "accepted",
      content_md: "中断済み",
    });
    // Turn 3: user posted, job failed
    const user3Failed = msg({
      id: "u3",
      turn_seq: 3,
      server_seq: 6,
      sender_type: "user",
      delivery_status: "accepted",
      content_md: "ターン3（失敗した投稿）",
    });
    const ai3Failed = msg({
      id: "a3-failed",
      turn_seq: 3,
      server_seq: 7,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "failed",
      content_md: "エラー",
    });
    // Turn 4: new user post
    const user4 = msg({
      id: "u4",
      turn_seq: 4,
      server_seq: 8,
      sender_type: "user",
      delivery_status: "accepted",
      content_md: "ターン4",
    });
    // Turn 5: queued later after turn 4 (must NOT leak into turn 4 confirmed_history)
    const user5Later = msg({
      id: "u5",
      turn_seq: 5,
      server_seq: 9,
      sender_type: "user",
      delivery_status: "accepted",
      content_md: "ターン5（後続）",
    });

    const conversation = [
      user5Later,
      ai2CancelledPartial,
      user1,
      sys2Notice,
      ai1,
      user3Failed,
      ai3Failed,
      user2Unanswered,
      user4,
    ];

    // 1. Boundary calculation (max server_seq of eligible messages with turn_seq < 4 is u3 = 6, NOT a3-failed = 7)
    const cutoffServerSeq = computeHistoryCutoffServerSeq(conversation, 4);
    expect(cutoffServerSeq).toBe(6);

    // 2. Base history & confirmed_history selection
    const baseHistory = selectBaseHistoryMessages(conversation, 4, cutoffServerSeq);
    expect(baseHistory.map((m) => m.id)).toEqual(["u1", "a1", "u2", "u3"]);

    const confirmedHistory = selectConfirmedHistoryMessages(conversation, 4, cutoffServerSeq, "u4");
    expect(confirmedHistory.map((m) => m.id)).toEqual(["u1", "a1", "u2", "u3", "u4"]);

    // 3. Fingerprint comparison: session from Turn 1 ([u1, a1]) MUST NOT match Turn 4 base ([u1, a1, u2, u3])
    const turn1SessionFp = await computeHistoryFingerprint([user1, ai1]);
    const turn4BaseFp = await computeBaseHistoryFingerprint(conversation, 4, cutoffServerSeq);
    expect(turn4BaseFp).not.toBe(turn1SessionFp);

    // Explicitly passing an ineligible message to computeHistoryFingerprint throws
    await expect(computeHistoryFingerprint([ai2CancelledPartial])).rejects.toThrow(
      /Ineligible message/,
    );
    await expect(computeHistoryFingerprint([ai3Failed])).rejects.toThrow(/Ineligible message/);
    await expect(computeHistoryFingerprint([sys2Notice])).rejects.toThrow(/Ineligible message/);
  });

  it("allows injecting a custom SHA-256 function", async () => {
    const calls: string[] = [];
    const customHash = (input: string): string => {
      calls.push(input);
      return `h(${input.length})`;
    };

    const user1 = msg({ id: "u1", turn_seq: 1, server_seq: 1, content_md: "abc" });
    const fp = await computeHistoryFingerprint([user1], { sha256Hex: customHash });
    expect(calls[0]).toBe("abc");
    expect(calls[1]).toBe('\n["u1",1,"user",null,"h(3)"]');
    expect(fp).toBe(`h(${(calls[1] ?? "").length})`);
  });
  it("B12 C-02: keeps base history and fingerprint stable after a late prior-turn reply", async () => {
    const priorUser = msg({ id: "u1", turn_seq: 1, server_seq: 1 });
    const onTimeReply = msg({
      id: "a1",
      turn_seq: 1,
      server_seq: 2,
      sender_type: "ai_member",
      sender_member_id: "member-a",
      delivery_status: "completed",
      content_md: "境界確定前の応答",
    });
    const currentUser = msg({ id: "u2", turn_seq: 2, server_seq: 3 });
    const before = [priorUser, onTimeReply, currentUser];
    const cutoffServerSeq = computeHistoryCutoffServerSeq(before, currentUser.turn_seq);
    expect(cutoffServerSeq).toBe(onTimeReply.server_seq);

    const lateReply = msg({
      id: "b1",
      turn_seq: 1,
      server_seq: 4,
      sender_type: "ai_member",
      sender_member_id: "member-b",
      delivery_status: "completed",
      content_md: "境界確定後の応答",
    });
    expect(isHistoryEligible(lateReply)).toBe(true);
    expect(lateReply.server_seq).toBeGreaterThan(cutoffServerSeq);

    const after = [...before, lateReply];
    const baseBefore = selectBaseHistoryMessages(before, currentUser.turn_seq, cutoffServerSeq);
    expect(baseBefore).toEqual([priorUser, onTimeReply]);
    expect(selectBaseHistoryMessages(after, currentUser.turn_seq, cutoffServerSeq)).toEqual(
      baseBefore,
    );

    const fingerprintBefore = await computeBaseHistoryFingerprint(
      before,
      currentUser.turn_seq,
      cutoffServerSeq,
    );
    expect(await computeBaseHistoryFingerprint(after, currentUser.turn_seq, cutoffServerSeq)).toBe(
      fingerprintBefore,
    );
  });
});
