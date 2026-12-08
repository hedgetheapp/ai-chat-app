import { z } from "zod";

const nonBlank = z.string().refine((value) => value.trim().length > 0);
const flag = z.union([z.literal(0), z.literal(1)]);
const positiveInteger = z.number().int().positive();

export const allowedEffortsSchema = z.array(nonBlank).refine((values) => {
  return new Set(values).size === values.length;
}, "Effort values must be unique");

const historyLimitSchema = z.discriminatedUnion("unit", [
  z.strictObject({
    max: positiveInteger,
    unit: z.literal("utf8_bytes"),
    scope: z.enum(["serialized_structured_history", "serialized_text_history", "full_message"]),
  }),
  z.strictObject({
    max: positiveInteger,
    unit: z.literal("input_tokens"),
    scope: z.literal("structured_history_messages"),
    counting_method: z.literal("per_model"),
  }),
]);

const modelSchema = z.strictObject({
  model_slug: nonBlank,
  display_name: nonBlank,
  allowed_efforts: allowedEffortsSchema.nullable(),
  is_default: flag,
  sort_order: z.number().int().nonnegative(),
  input_budget: z
    .strictObject({
      counting_method: nonBlank,
      max_input_tokens: positiveInteger,
    })
    .optional(),
});

export const providerDefinitionSchema = z
  .strictObject({
    provider_key: nonBlank,
    display_name: nonBlank,
    adapter_type: nonBlank,
    capabilities: z.strictObject({
      supports_model_selection: flag,
      supports_effort_selection: flag,
      supports_custom_prompt: flag,
      supports_usage_reporting: flag,
      supports_server_session: flag,
      supports_file_injection: flag,
      supports_streaming: flag,
      observed_model_only: flag,
    }),
    metadata: z.strictObject({
      history_reconstruction_limit: historyLimitSchema,
    }),
    models: z.array(modelSchema),
  })
  .superRefine(({ capabilities, metadata, models }, context) => {
    const reject = (message: string) => {
      context.addIssue({ code: "custom", path: ["models"], message });
    };

    if (models.length > 0 && !capabilities.supports_model_selection) {
      reject("Model rows require model selection");
    }
    if (capabilities.observed_model_only && capabilities.supports_model_selection) {
      reject("Observed-only models cannot be selected");
    }
    if (new Set(models.map((model) => model.model_slug)).size !== models.length) {
      reject("Model slugs must be unique within a provider");
    }
    if (models.length > 0 && models.filter((model) => model.is_default === 1).length !== 1) {
      reject("A nonempty model catalog requires exactly one default");
    }

    for (const model of models) {
      if (!capabilities.supports_effort_selection && model.allowed_efforts?.length) {
        reject(`${model.model_slug}: explicit efforts require effort selection`);
      }
      if (metadata.history_reconstruction_limit.unit === "input_tokens" && !model.input_budget) {
        reject(`${model.model_slug}: a verified counting method and input budget are required`);
      }
    }
  });

export type ProviderDefinition = z.infer<typeof providerDefinitionSchema>;

export const requiredProviderKeys = [
  "gemini_agy",
  "chatgpt_plan",
  "muse_gadget",
  "codex_exec",
] as const;

export const providerDefinitions: readonly ProviderDefinition[] = [
  {
    provider_key: "gemini_agy",
    display_name: "Gemini (agy)",
    adapter_type: "gemini_agy",
    capabilities: {
      supports_model_selection: 1,
      supports_effort_selection: 1,
      supports_custom_prompt: 1,
      supports_usage_reporting: 1,
      supports_server_session: 1,
      supports_file_injection: 1,
      supports_streaming: 0,
      observed_model_only: 0,
    },
    metadata: {
      history_reconstruction_limit: {
        max: 65_536,
        unit: "utf8_bytes",
        scope: "serialized_structured_history",
      },
    },
    models: [
      {
        model_slug: "gemini-4-neon",
        display_name: "Gemini 4 Neon",
        allowed_efforts: ["low", "high"],
        is_default: 1,
        sort_order: 0,
      },
    ],
  },
  {
    provider_key: "chatgpt_plan",
    display_name: "ChatGPT (ラッパー)",
    adapter_type: "chatgpt_plan",
    capabilities: {
      supports_model_selection: 1,
      supports_effort_selection: 1,
      supports_custom_prompt: 1,
      supports_usage_reporting: 1,
      supports_server_session: 0,
      supports_file_injection: 0,
      supports_streaming: 0,
      observed_model_only: 0,
    },
    metadata: {
      history_reconstruction_limit: {
        max: 16_384,
        unit: "input_tokens",
        scope: "structured_history_messages",
        counting_method: "per_model",
      },
    },
    // B4s2 §2.4: register models after confirming the plan route's tokenizer and input budget.
    models: [],
  },
  {
    provider_key: "muse_gadget",
    display_name: "Muse (musegadget)",
    adapter_type: "muse_gadget",
    capabilities: {
      supports_model_selection: 0,
      supports_effort_selection: 0,
      supports_custom_prompt: 0,
      supports_usage_reporting: 0,
      supports_server_session: 1,
      supports_file_injection: 0,
      supports_streaming: 0,
      observed_model_only: 1,
    },
    metadata: {
      history_reconstruction_limit: {
        max: 32_768,
        unit: "utf8_bytes",
        scope: "full_message",
      },
    },
    models: [],
  },
  {
    provider_key: "codex_exec",
    display_name: "Codex (codex exec)",
    adapter_type: "codex_exec",
    capabilities: {
      supports_model_selection: 1,
      supports_effort_selection: 1,
      supports_custom_prompt: 1,
      supports_usage_reporting: 1,
      supports_server_session: 1,
      supports_file_injection: 1,
      supports_streaming: 0,
      observed_model_only: 0,
    },
    metadata: {
      history_reconstruction_limit: {
        max: 65_536,
        unit: "utf8_bytes",
        scope: "serialized_text_history",
      },
    },
    models: [
      {
        model_slug: "gpt-6.1-terra",
        display_name: "GPT-6.1 Terra",
        allowed_efforts: ["low", "high"],
        is_default: 1,
        sort_order: 0,
      },
    ],
  },
];
