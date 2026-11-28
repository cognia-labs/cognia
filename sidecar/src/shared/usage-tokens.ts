/** One model request's reported usage, in either SDK's spelling. */
export interface StepUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * The billed tokens of one usage report: what a run's hold is charged
 * (`runtimes/common/run-budget.ts`) and what a model-backed hook settles
 * (`hooks/native-executor.ts`).
 */
export function usageTokens(usage: StepUsage): number {
  return (
    (usage.input_tokens ?? usage.inputTokens ?? 0) +
    (usage.output_tokens ?? usage.outputTokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}
