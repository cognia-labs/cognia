/**
 * Why a progressive read was refused (ADR-0115 §12): a source out of scope, a
 * revision that is gone, a spent budget, malformed arguments. Every reader
 * (the knowledge bases', the workspace files', the twin's fragments) throws
 * it, and the `retrieval_*` tools, the plugin project API and the sources
 * card report its `code`. The code never says more than the caller may know:
 * an out-of-scope source and a missing one read the same.
 */
export class RetrievalReadingError extends Error {
  constructor(public readonly code: string) {
    super(code)
    this.name = "RetrievalReadingError"
  }
}

export function failReading(code: string): never {
  throw new RetrievalReadingError(code)
}

/** An optional integer argument within `[min, max]`, or `fallback` when absent. */
export function readingNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < min || value > max)
    return failReading("invalid_arguments")
  return value
}

/** A non-empty identifier of at most 512 characters. */
export function readingIdentifier(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 512)
    failReading("invalid_arguments")
}
