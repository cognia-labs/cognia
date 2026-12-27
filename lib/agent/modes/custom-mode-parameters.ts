import { z } from "zod"

// The settings editor and CLI both accept mode files. Keep their parameter
// contract independent of the desktop store and the Node filesystem loader.
export const modeParameters = z.object({
  model: z.string().trim().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
})

export const modeOverrides = z.object({
  modelOverride: modeParameters.shape.model,
  /** Where `modelOverride` was picked. The CLI has one provider and cannot follow it. */
  providerOverride: z.string().trim().min(1).optional(),
  temperatureOverride: modeParameters.shape.temperature,
  maxTokensOverride: modeParameters.shape.maxTokens,
})

/** GUI exports include flat aliases. The authored overrides own the value. */
export const importedParameters = modeParameters
  .extend(modeOverrides.shape)
  .transform((fields) => ({
    model: fields.modelOverride ?? fields.model,
    temperature: fields.temperatureOverride ?? fields.temperature,
    maxTokens: fields.maxTokensOverride ?? fields.maxTokens,
  }))
