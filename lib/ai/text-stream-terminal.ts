/**
 * The SDK's textStream projects only text. Errors arrive on onError and a
 * truncated stream can drain with finishReason "other". Each request owns
 * one collector so the original provider failure survives that projection.
 */
export class TextStreamFinishError extends Error {
  constructor(readonly reason: string | undefined) {
    super(`Model stream ended with ${reason ?? "no finish reason"}`)
    this.name = "TextStreamFinishError"
  }
}

export function textFinishReason(reason: string | undefined): "stop" | "length" | "tool_calls" {
  if (reason === "stop" || reason === "length") return reason
  if (reason === "tool-calls" || reason === "tool_calls") return "tool_calls"
  throw new TextStreamFinishError(reason)
}

export function createTextStreamTerminal() {
  let failure: unknown
  return {
    onError({ error }: { error: unknown }) {
      failure ??= error
    },
    async finish(
      result: { finishReason: PromiseLike<string | undefined> | string | undefined },
      signal?: AbortSignal
    ) {
      signal?.throwIfAborted()
      if (failure != null) throw failure
      return textFinishReason(await result.finishReason)
    },
  }
}
