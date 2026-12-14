/**
 * A LocalProfile's id and the names of its databases, as a zero-import leaf.
 *
 * An account's main database is `cognia-account-<id>`, renamed
 * `cognia-account-<id>-encrypted-v1` once its content is encrypted, and its
 * runtime-target databases extend the same prefix (`target-registry.ts`). The
 * data layer opens, migrates, cleans up and deletes these databases, so the
 * names, and the id check that keeps an id from escaping its prefix, sit here
 * in the foundation instead of in the account kernel that also reads them
 * (ADR-0250 §14, G2).
 *
 * `AccountRegistryError` lives here because the id check throws it. The
 * account registry throws its other codes.
 */

export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/

export type AccountRegistryErrorCode =
  | "invalid-account-id"
  | "invalid-display-name"
  | "account-not-found"
  | "account-exists"
  | "last-account"
  | "replacement-required"

export class AccountRegistryError extends Error {
  readonly code: AccountRegistryErrorCode

  constructor(code: AccountRegistryErrorCode, message: string) {
    super(message)
    this.name = "AccountRegistryError"
    this.code = code
  }
}

export function assertAccountId(localAccountId: string): string {
  if (!ACCOUNT_ID_PATTERN.test(localAccountId)) {
    throw new AccountRegistryError(
      "invalid-account-id",
      "Account id must be 6-64 characters and contain only letters, numbers, underscores, or hyphens."
    )
  }
  return localAccountId
}

export const ACCOUNT_DB_PREFIX = "cognia-account-"

export function accountDatabaseName(localAccountId: string): string {
  return `${ACCOUNT_DB_PREFIX}${assertAccountId(localAccountId)}`
}

/** Appended to an account's database name once its content is encrypted. */
export const ENCRYPTED_ACCOUNT_DB_SUFFIX = "-encrypted-v1"

export function encryptedAccountDatabaseName(localAccountId: string): string {
  return `${accountDatabaseName(localAccountId)}${ENCRYPTED_ACCOUNT_DB_SUFFIX}`
}
