import { z } from "zod";

const nonblank = z.string().trim().min(1);
const hhmm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const timestamp = z.iso.datetime({ offset: true });
export const NotificationKindSchema = z.enum(["approval_waiting", "critical_error"]);

export const NotificationPreferencesSchema = z.object({
  quiet_hours_enabled: z.boolean(),
  quiet_start_hhmm: hhmm,
  quiet_end_hhmm: hhmm,
  timezone: nonblank,
  notify_approval_waiting: z.boolean(),
  notify_critical_error: z.boolean(),
});

export const NotificationPreferencesResponseSchema = NotificationPreferencesSchema.extend({
  user_id: nonblank,
  updated_at: timestamp,
});

// Endpoint fingerprints are SHA-256 of exact UTF-8 endpoint bytes.
// Generations are monotonically increasing server-side revocation epochs.
export const PushFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const PushGenerationSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const PushFingerprintLookupInputSchema = z.strictObject({
  fingerprint: PushFingerprintSchema,
});
const fenceObservation = {
  generation: PushGenerationSchema,
  phase: z.enum(["ready", "closing"]),
};
export const PushFingerprintLookupResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("matched"), id: nonblank, ...fenceObservation }),
  z.strictObject({ status: z.literal("missing"), ...fenceObservation }),
  z.strictObject({ status: z.literal("ambiguous"), ...fenceObservation }),
]);
export const PushFenceBeginSchema = z.strictObject({
  fingerprint: PushFingerprintSchema,
  expected_generation: PushGenerationSchema,
  token: z.uuid(),
});
export const PushFenceGuardSchema = z.strictObject({
  fingerprint: PushFingerprintSchema,
  generation: PushGenerationSchema,
  token: z.uuid(),
});
// Explicit recovery of an already-closing, uniquely identified Web Push row.
// The response uses PushFenceGuardSchema, never the ordinary lookup contract.
export const PushFenceResumeSchema = z.strictObject({
  fingerprint: PushFingerprintSchema,
  generation: PushGenerationSchema.min(1),
  id: z.string().min(1),
});
export const PushFenceResponseSchema = z.strictObject(fenceObservation);
export type PushFingerprintLookupResponse = z.infer<typeof PushFingerprintLookupResponseSchema>;
export type PushFenceBegin = z.infer<typeof PushFenceBeginSchema>;
export type PushFenceGuard = z.infer<typeof PushFenceGuardSchema>;
export type PushFenceResume = z.infer<typeof PushFenceResumeSchema>;

// A Web Push endpoint is an HTTPS URL; an FCM registration token is opaque.
export const PushSubscriptionInputSchema = z.discriminatedUnion("channel", [
  z.object({
    channel: z.literal("web_push"),
    endpoint: z.url({ protocol: /^https$/ }),
    p256dh: nonblank,
    auth: nonblank,
    fence_generation: PushGenerationSchema.optional(),
    device_label: nonblank.nullish(),
  }),
  z.object({
    channel: z.literal("fcm"),
    endpoint: nonblank,
    device_label: nonblank.nullish(),
  }),
]);

// Registration receipts never return a provider credential or destination token.
export const PushSubscriptionResponseSchema = z.object({
  id: nonblank,
  channel: z.enum(["web_push", "fcm"]),
  device_label: nonblank.nullish(),
  created_at: timestamp,
  last_used_at: timestamp.nullable(),
});

export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;
export type NotificationPreferencesResponse = z.infer<typeof NotificationPreferencesResponseSchema>;
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInputSchema>;
export type PushSubscriptionResponse = z.infer<typeof PushSubscriptionResponseSchema>;
