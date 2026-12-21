import { asGitError } from "@cognia/plugin-contract/types/git/index"

/**
 * Format a thrown Git error, preferring the structured `detail` or `kind`
 * payload before falling back to `Error.message` / `String(err)`.
 */
export function gitErrorDetail(err: unknown): string {
  const payload = asGitError(err)
  if (payload?.detail) return payload.detail
  if (payload?.kind) return payload.kind
  return err instanceof Error ? err.message : String(err)
}
