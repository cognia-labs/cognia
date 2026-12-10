/** The span's token usage, in the renderer's `SpanUsage` terms. */
export interface StepSpanUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  cacheCreation5mTokens?: number
  cacheCreation1hTokens?: number
}
