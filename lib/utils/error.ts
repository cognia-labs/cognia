/**
 * Canonical unknown-error message extractor.
 */

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
