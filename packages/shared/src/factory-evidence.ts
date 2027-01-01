import { z } from "zod";

export const FactoryVerdictSchema = z.enum(["PASS", "DESIGN_NG", "ESCALATED"]);
export const FactoryCiStatusSchema = z.enum(["green", "red", "pending"]);

const nonblank = z.string().trim().min(1);
const decisionOption = z.object({ label: nonblank, description: nonblank });

const factoryEvidenceFields = {
  case_id: nonblank,
  task_id: nonblank,
  pr_number: z.number().int().positive().nullish(),
  head_sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i),
  verdict: FactoryVerdictSchema,
  ci_status: FactoryCiStatusSchema,
  summary_lines: z.array(nonblank.regex(/^[^\r\n]*$/)).max(5),
  decision_options: z.tuple([decisionOption, decisionOption]).nullish(),
  evidence_ref: nonblank.nullish(),
};

/** Arrays stay structured on the wire; the database stores their JSON representation. */
export const FactoryEvidenceInputSchema = z.object({
  ...factoryEvidenceFields,
  // Registration may omit the round; an omitted round is the first round.
  round: z.number().int().positive().default(1),
});

/**
 * A stored evidence row always carries the round it was recorded with, so a
 * response must state it explicitly and never invent one by default.
 */
export const FactoryEvidenceResponseSchema = z.object({
  ...factoryEvidenceFields,
  round: z.number().int().positive(),
  id: nonblank,
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
});

export type FactoryEvidenceInput = z.input<typeof FactoryEvidenceInputSchema>;
export type FactoryEvidenceResponse = z.infer<typeof FactoryEvidenceResponseSchema>;
