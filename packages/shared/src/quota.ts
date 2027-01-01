import { z } from "zod";

const instant = z.iso.datetime({ offset: true });
const nonblank = z.string().trim().min(1);

/** The calendar window one entry aggregates: a day, a week or a month. */
export const QuotaPeriodKindSchema = z.enum(["day", "week", "month"]);

/** Whether the connection behind an entry is known to be up, down, or was not observed. */
export const QuotaConnectionStatusSchema = z.enum(["connected", "disconnected", "unknown"]);

/**
 * One usage total per resource and unit. An unknown limit is not a zero allowance.
 * usage_rate is exactly used / limit when the limit is a known positive number
 * (0 means nothing used yet, 1 means the limit is exactly reached, above 1 means
 * the limit is already exceeded) and null when no rate exists, i.e. the limit is
 * unknown or zero. The rate is never rounded: a value that differs from the
 * quotient is rejected, so a parsed total cannot carry a rate that contradicts
 * its own counters.
 */
export const QuotaTotalSchema = z
  .object({
    resource: nonblank,
    unit: nonblank,
    used: z.number().nonnegative(),
    limit: z.number().nonnegative().nullable(),
    usage_rate: z.number().nonnegative().nullable(),
  })
  .refine(
    (value) => {
      if (value.limit === null || value.limit === 0) {
        return value.usage_rate === null;
      }
      return value.usage_rate === value.used / value.limit;
    },
    {
      path: ["usage_rate"],
      message:
        "usage_rate must be exactly used / limit when the limit is a known positive number, and null when the limit is unknown or zero",
    },
  );

/**
 * Usage for one observed subject over one period. seat_id identifies the seat and
 * is null for a provider-wide aggregate, so the two never collapse into each other.
 * resets_at is the provider's own reset time, which is independent of period_end,
 * and null when the reset time is not known.
 */
export const QuotaSummaryEntrySchema = z
  .object({
    provider: nonblank,
    seat_id: nonblank.nullable(),
    period_kind: QuotaPeriodKindSchema,
    period_start: instant,
    period_end: instant,
    resets_at: instant.nullable(),
    connection_status: QuotaConnectionStatusSchema,
    totals: z.array(QuotaTotalSchema),
  })
  .refine((value) => Date.parse(value.period_start) < Date.parse(value.period_end), {
    path: ["period_end"],
    message: "The quota window must end after it starts",
  });

/** Subjects and periods travel side by side and stay distinguishable after parsing. */
export const QuotaSummaryResponseSchema = z.object({
  entries: z.array(QuotaSummaryEntrySchema),
});

export type QuotaPeriodKind = z.infer<typeof QuotaPeriodKindSchema>;
export type QuotaConnectionStatus = z.infer<typeof QuotaConnectionStatusSchema>;
export type QuotaTotal = z.infer<typeof QuotaTotalSchema>;
export type QuotaSummaryEntry = z.infer<typeof QuotaSummaryEntrySchema>;
export type QuotaSummaryResponse = z.infer<typeof QuotaSummaryResponseSchema>;
