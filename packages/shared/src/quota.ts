import { z } from "zod";

const instant = z.iso.datetime({ offset: true });

/** One usage total per resource and unit. An unknown limit is not a zero allowance. */
export const QuotaTotalSchema = z.object({
  resource: z.string().trim().min(1),
  unit: z.string().trim().min(1),
  used: z.number().nonnegative(),
  limit: z.number().nonnegative().nullable(),
});

export const QuotaSummaryResponseSchema = z
  .object({
    period_start: instant,
    period_end: instant,
    totals: z.array(QuotaTotalSchema),
  })
  .refine((value) => Date.parse(value.period_start) < Date.parse(value.period_end), {
    path: ["period_end"],
    message: "The quota window must end after it starts",
  });

export type QuotaTotal = z.infer<typeof QuotaTotalSchema>;
export type QuotaSummaryResponse = z.infer<typeof QuotaSummaryResponseSchema>;
