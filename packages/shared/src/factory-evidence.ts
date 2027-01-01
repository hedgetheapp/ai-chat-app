import { z } from "zod";

export const FactoryVerdictSchema = z.enum(["PASS", "DESIGN_NG", "ESCALATED"]);
export const FactoryCiStatusSchema = z.enum(["green", "red", "pending"]);

const nonblank = z.string().trim().min(1);
const decisionOption = z.object({ label: nonblank, description: nonblank });

/** Arrays stay structured on the wire; the database stores their JSON representation. */
export const FactoryEvidenceInputSchema = z.object({
  case_id: nonblank,
  task_id: nonblank,
  pr_number: z.number().int().positive().nullish(),
  head_sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i),
  round: z.number().int().positive().default(1),
  verdict: FactoryVerdictSchema,
  ci_status: FactoryCiStatusSchema,
  summary_lines: z.array(nonblank.regex(/^[^\r\n]*$/)).max(5),
  decision_options: z.tuple([decisionOption, decisionOption]).nullish(),
  evidence_ref: nonblank.nullish(),
});

export const FactoryEvidenceResponseSchema = FactoryEvidenceInputSchema.extend({
  id: nonblank,
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
});

export type FactoryEvidenceInput = z.input<typeof FactoryEvidenceInputSchema>;
export type FactoryEvidenceResponse = z.infer<typeof FactoryEvidenceResponseSchema>;
