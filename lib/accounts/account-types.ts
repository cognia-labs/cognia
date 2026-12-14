import { AccountRegistryError } from "@/lib/runtime/account-database-name"

import type { QuickUnlockEnrollment } from "./quick-unlock/types"

export const ACCOUNT_REGISTRY_STATE_ID = "singleton"

export interface PasswordVerifierRecord {
  algorithm: string
  salt: string
  hash: string
  params: Record<string, unknown>
}

export interface LocalAccountRecord {
  id: string
  displayName: string
  passwordVerifier: PasswordVerifierRecord
  createdAt: number
  updatedAt: number
  /** Absent on existing profiles, which always require their chosen password. */
  protection?: "device" | "password"
  /**
   * Desktop only: the owner chose "unlock automatically on this device", so
   * the password also sits in the native secret store and boot opens the
   * profile without a prompt. The password keeps working on the lock screen.
   * Meaningless on `protection: "device"`, which never has a typed password.
   * Non-indexed, so adding it needs no registry version bump. See
   * `lib/accounts/desktop-local-account.ts`.
   */
  rememberOnDevice?: boolean
  /**
   * Optional per-account avatar as a downscaled, size-capped data URL (the
   * same shape `ProfileAvatarPicker` / `lib/profile/avatar-image.ts` produce).
   * Non-indexed, so adding it needs no registry-DB version bump; absent on
   * records created before avatars existed.
   */
  avatarDataUrl?: string
  /**
   * Enrolled quick-unlock methods. Non-indexed, so adding it needed no
   * registry version bump. Absent on every account that has never enrolled
   * one, and removed again when the last is deleted.
   */
  quickUnlock?: QuickUnlockEnrollment[]
}

export interface AccountRegistryState {
  id: typeof ACCOUNT_REGISTRY_STATE_ID
  activeAccountId: string | null
  updatedAt: number
}

export function normalizeAccountDisplayName(displayName: string): string {
  const trimmed = displayName.trim()
  if (!trimmed) {
    throw new AccountRegistryError("invalid-display-name", "Account display name is required.")
  }
  return trimmed
}

export function clonePasswordVerifier(verifier: PasswordVerifierRecord): PasswordVerifierRecord {
  return {
    algorithm: verifier.algorithm,
    salt: verifier.salt,
    hash: verifier.hash,
    params: { ...verifier.params },
  }
}
