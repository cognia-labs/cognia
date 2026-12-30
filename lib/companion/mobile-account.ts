import { DEFAULT_LOCAL_ACCOUNT_ID } from "@/lib/accounts/active-account-id"
import type { AccountStoreState } from "@/stores/account/account-store"
import { activeAccountNamespace } from "./credential-book"

type AccountProfile = Pick<AccountStoreState, "activeAccountId" | "unlockedAccountId" | "accounts">

/** Only phones that predate local accounts use the historical pairing namespace. */
export function mobileCompanionAccountId(profile: AccountProfile): string | null {
  if (profile.activeAccountId !== profile.unlockedAccountId) return null
  if (profile.unlockedAccountId) return profile.unlockedAccountId
  return profile.accounts.length === 0
    ? (activeAccountNamespace() ?? DEFAULT_LOCAL_ACCOUNT_ID)
    : null
}
