import {
  type NotificationPreferences,
  NotificationPreferencesResponseSchema,
  NotificationPreferencesSchema,
  type PushSubscriptionInput,
  PushSubscriptionResponseSchema,
} from "@ai-chat-app/shared";
import { ApiHttpError, fetchJson, isRecord } from "../lib/api-client";

const base = "/api/v1/notifications";
async function request(path: string, method: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetchJson(base + path, {
    method,
    body,
    signal,
    cache: "no-store",
    readBody: (info) => info.ok && info.status !== 204,
  });
  if (!response.ok || response.redirected) throw new ApiHttpError(response.status);
  return response.raw;
}

export async function preferences(signal?: AbortSignal) {
  return NotificationPreferencesResponseSchema.parse(
    await request("/preferences", "GET", undefined, signal),
  );
}

export async function savePreferences(value: NotificationPreferences) {
  return NotificationPreferencesResponseSchema.parse(
    await request("/preferences", "PUT", NotificationPreferencesSchema.parse(value)),
  );
}

export async function subscriptions(signal?: AbortSignal) {
  return PushSubscriptionResponseSchema.array().parse(
    await request("/subscriptions", "GET", undefined, signal),
  );
}

export async function registerDevice(input: PushSubscriptionInput) {
  return PushSubscriptionResponseSchema.parse(await request("/subscriptions", "POST", input));
}

export async function removeDevice(id: string) {
  try {
    await request(`/subscriptions/${encodeURIComponent(id)}`, "DELETE");
  } catch (error) {
    if (!(error instanceof ApiHttpError && error.status === 404)) throw error;
  }
}

export async function testNotification() {
  const result = await request("/test", "POST");
  if (!isRecord(result)) throw new Error("Invalid test result");
  if (result.status === "sent") return "送信しました";
  if (result.status === "noop") return "送信できる端末がありません";
  throw new Error("Test notification failed");
}
