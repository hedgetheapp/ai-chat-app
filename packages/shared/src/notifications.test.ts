import { describe, expect, it } from "vitest";
import {
  NotificationPreferencesSchema,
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
