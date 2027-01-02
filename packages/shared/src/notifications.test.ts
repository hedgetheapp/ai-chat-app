import { describe, expect, it } from "vitest";
import {
  NotificationPreferencesSchema,
  PushFenceBeginSchema,
  PushFenceGuardSchema,
  PushFenceResumeSchema,
  PushFingerprintLookupResponseSchema,
  PushSubscriptionInputSchema,
  PushSubscriptionResponseSchema,
} from "./index.js";

const web = {
  channel: "web_push",
  endpoint: "https://example.invalid/push",
  p256dh: "example-public-key",
  auth: "example-auth",
};

describe("push subscriptions", () => {
  it("requires both Web Push keys and a secure endpoint", () => {
    expect(PushSubscriptionInputSchema.safeParse(web).success).toBe(true);
    for (const change of [{ p256dh: undefined }, { auth: " " }, { endpoint: "example" }]) {
      expect(PushSubscriptionInputSchema.safeParse({ ...web, ...change }).success).toBe(false);
    }
  });

  it("treats an FCM destination as opaque and does not require Web Push keys", () => {
    const fcm = { channel: "fcm", endpoint: "example-registration" };
    expect(PushSubscriptionInputSchema.parse(fcm)).toEqual(fcm);
    expect(PushSubscriptionInputSchema.safeParse({ ...fcm, endpoint: "" }).success).toBe(false);
    expect(PushSubscriptionInputSchema.safeParse({ ...fcm, channel: "other" }).success).toBe(false);
  });

  it("accepts only integer nonnegative fence generations on Web Push", () => {
    expect(PushSubscriptionInputSchema.safeParse({ ...web, fence_generation: 2 }).success).toBe(
      true,
    );
    for (const fence_generation of [-1, 0.5, Infinity, "2"]) {
      expect(PushSubscriptionInputSchema.safeParse({ ...web, fence_generation }).success).toBe(
        false,
      );
    }
    const fingerprint = "a".repeat(64);
    const token = "01234567-89ab-4def-8123-456789abcdef";
    expect(
      PushFenceBeginSchema.safeParse({ fingerprint, token, expected_generation: 0 }).success,
    ).toBe(true);
    expect(PushFenceGuardSchema.safeParse({ fingerprint, token, generation: 1 }).success).toBe(
      true,
    );
    expect(
      PushFenceBeginSchema.safeParse({ fingerprint: "A".repeat(64), token, expected_generation: 0 })
        .success,
    ).toBe(false);
  });
  it("allows an opaque ID only on an exact match and rejects secret or extra fields", () => {
    const matched = { status: "matched", id: "opaque", generation: 1, phase: "closing" };
    expect(PushFingerprintLookupResponseSchema.parse(matched)).toEqual(matched);
    for (const invalid of [
      { ...matched, endpoint: web.endpoint },
      { ...matched, auth: web.auth },
      { ...matched, p256dh: web.p256dh },
      { ...matched, token: "01234567-89ab-4def-8123-456789abcdef" },
      { ...matched, status: "ambiguous" },
      { ...matched, status: "missing" },
      { ...matched, id: undefined },
    ])
      expect(PushFingerprintLookupResponseSchema.safeParse(invalid).success).toBe(false);
    for (const status of ["missing", "ambiguous"])
      expect(
        PushFingerprintLookupResponseSchema.safeParse({ status, generation: 0, phase: "ready" })
          .success,
      ).toBe(true);
  });

  it("does not expose credentials in registration receipts", () => {
    const receipt = PushSubscriptionResponseSchema.parse({
      ...web,
      id: "example-id",
      created_at: "2027-01-01T00:00:00Z",
      last_used_at: null,
    });
    expect(receipt).not.toHaveProperty("endpoint");
    expect(receipt).not.toHaveProperty("auth");
    expect(receipt).not.toHaveProperty("p256dh");
  });

  it("requires exact identity and a positive closing epoch for explicit resume", () => {
    const input = { fingerprint: "a".repeat(64), generation: 1, id: "exact-id" };
    expect(PushFenceResumeSchema.parse(input)).toEqual(input);
    for (const change of [
      { id: "" },
      { id: undefined },
      { generation: 0 },
      { generation: 1.5 },
      { fingerprint: "bad" },
      { token: "01234567-89ab-4def-8123-456789abcdef" },
      { user_id: "other" },
    ]) {
      expect(PushFenceResumeSchema.safeParse({ ...input, ...change }).success).toBe(false);
    }
  });
});

describe("notification preferences", () => {
  it("accepts an overnight quiet period and rejects impossible local times", () => {
    const prefs = {
      quiet_hours_enabled: true,
      quiet_start_hhmm: "23:00",
      quiet_end_hhmm: "07:00",
      timezone: "Asia/Tokyo",
      notify_approval_waiting: true,
      notify_critical_error: false,
    };
    expect(NotificationPreferencesSchema.parse(prefs)).toEqual(prefs);
    for (const invalid of ["24:00", "07:60", "7:00"]) {
      expect(
        NotificationPreferencesSchema.safeParse({ ...prefs, quiet_end_hhmm: invalid }).success,
      ).toBe(false);
    }
  });
});
