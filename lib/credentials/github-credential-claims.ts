/**
 * Which stored GitHub credentials the local profiles of this computer use.
 *
 * The profiles share one secret store, and one profile cannot look into the
 * database of another. So each writes the names it uses beside them, when it
 * opens and before it stores a new one. Only with a word from every profile
 * can a credential be called a leftover.
 */
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { getSettings } from "@/lib/db/settings"
import { getDb } from "@/lib/db/schema"
import { isTauri } from "@/lib/tauri"

export const GITHUB_CREDENTIAL_NAMESPACE = "integration-github-credentials"
const CLAIMS_PREFIX = "claims:"
const PREFIX_OF: Record<string, string> = { "github-pat": "pat:", "github-app": "app:" }

interface ClaimStore {
  save(key: string, value: string): Promise<void>
  load(key: string): Promise<string | null>
}

/** Everywhere else a profile has a secret store of its own, or there is only one. */
export const githubCredentialsAreShared = () => isTauri()

/** The credentials this profile's accounts and backup use, by their name in the store. */
export async function githubCredentialsInUse(): Promise<Set<string>> {
  const accounts = await getDb()
    .integrationAccounts.where("providerId")
    .anyOf(Object.keys(PREFIX_OF))
    .toArray()
  const names = new Set(
    accounts.map((account) => `${PREFIX_OF[account.providerId]}${account.authSessionId}`)
  )
  const backup = (await getSettings()).backupDestinations?.github?.credential
  if (backup?.kind === "auth-session" && PREFIX_OF[backup.providerId])
    names.add(`${PREFIX_OF[backup.providerId]}${backup.sessionId}`)
  return names
}

/** The profiles that said what they use, by the names in the store. */
export const githubCredentialClaimants = (names: readonly string[]) =>
  names
    .filter((name) => name.startsWith(CLAIMS_PREFIX))
    .map((name) => name.slice(CLAIMS_PREFIX.length))

/** What a profile said it uses, or undefined when it has not been open since it could say so. */
export async function readGithubCredentialClaims(
  store: Pick<ClaimStore, "load">,
  profileId: string
): Promise<string[] | undefined> {
  const raw = await store.load(`${CLAIMS_PREFIX}${profileId}`)
  if (raw === null) return undefined
  const names = JSON.parse(raw) as unknown
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
    throw new Error(`The GitHub credentials of profile "${profileId}" cannot be read`)
  return names
}

const writeClaims = (store: ClaimStore, names: Iterable<string>) =>
  store.save(`${CLAIMS_PREFIX}${getActiveAccountId()}`, JSON.stringify([...new Set(names)].sort()))

/** Says again what the open profile uses. */
export async function publishGithubCredentialClaims(
  store: ClaimStore = createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE)
): Promise<void> {
  if (githubCredentialsAreShared()) await writeClaims(store, await githubCredentialsInUse())
}

/** The profile is gone, so nothing it named is in use any more. */
export async function forgetGithubCredentialClaims(profileId: string): Promise<void> {
  if (githubCredentialsAreShared())
    await createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE).delete(`${CLAIMS_PREFIX}${profileId}`)
}

/** Adds one name before its credential is stored. */
export async function claimGithubCredential(store: ClaimStore, name: string): Promise<void> {
  if (!githubCredentialsAreShared()) return
  const known = (await readGithubCredentialClaims(store, getActiveAccountId())) ?? [
    ...(await githubCredentialsInUse()),
  ]
  await writeClaims(store, [...known, name])
}
