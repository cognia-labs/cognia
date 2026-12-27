/** Why a diagnostic did not run. Each code has a message in `providers.diagnostics.error.code`. */
export type ProviderDiagnosticErrorCode =
  | "not-configured"
  | "claude-account"
  | "host-key"
  | "key-missing"
  | "key-not-used"
  | "key-for-other-address"
  | "no-address"
  | "no-model"
  | "invalid-address"
  | "address-changed"
  | "too-many-requests"
  | "unknown-cost"
  | "over-budget"

/** A diagnostic refused before it sent anything. `values` fill the localized message. */
export class ProviderDiagnosticError extends Error {
  override readonly name = "ProviderDiagnosticError"

  constructor(
    readonly code: ProviderDiagnosticErrorCode,
    message: string,
    readonly values: Record<string, string | number> = {},
    options?: { cause?: unknown }
  ) {
    super(message)
    if (options?.cause !== undefined) this.cause = options.cause
  }
}
