/**
 * GitHub credentials no account uses any more. Earlier versions stored a token
 * before GitHub had accepted it, so each failed sign-in left one behind that
 * nothing in the app could show or delete.
 *
 * A person looks at the list and clears it. Nothing here happens on its own,
 * and clearing only forgets a credential: GitHub still accepts a valid one
 * until it is revoked there.
 */
import { LocalAccountRegistry } from "@/lib/accounts/account-db"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { appendIntegrationAudit } from "@/lib/db/integrations"
import { transport } from "@/lib/tauri"
import { GITHUB_INTEGRATION_ID, GITHUB_PLUGIN_ID } from "./github-account"
import {
  GITHUB_CREDENTIAL_NAMESPACE,
  githubCredentialClaimants,
  githubCredentialsAreShared,
  githubCredentialsInUse,
  readGithubCredentialClaims,
} from "@/lib/credentials/github-credential-claims"

export interface StrandedGithubCredential {
  /** Its name in the secret store; says nothing about the credential itself. */
  id: string
  kind: "token" | "app"
  /** The name that was typed with it. */
  label?: string
  /** The server that was typed with it; absent for github.com. */
  hostUrl?: string
}

export interface StrandedGithubCredentials {
  credentials: StrandedGithubCredential[]
  /**
   * Local profiles that have not been open since they could say what they use.
   * One of these may belong to them, so nothing is cleared before that.
   */
  unopenedProfiles: string[]
}

/** Another profile may use one of the credentials; it has to be opened once first. */
export class StrandedCredentialsUncertain extends Error {
  constructor(readonly profiles: string[]) {
    super("Some local profiles have not said which GitHub credentials they use")
    this.name = "StrandedCredentialsUncertain"
  }
}

export interface StrandedGithubDeps {
  names?: () => Promise<string[]>
  profiles?: () => Promise<{ id: string; displayName: string }[]>
}

const storedNames = () =>
  transport.call<string[]>("secret_store_names", { namespace: GITHUB_CREDENTIAL_NAMESPACE })
const localProfiles = () => new LocalAccountRegistry().listAccounts()

function typedDetails(raw: string | null): Pick<StrandedGithubCredential, "label" | "hostUrl"> {
  try {
    const { accountLabel, hostUrl } = JSON.parse(raw ?? "{}") as Record<string, unknown>
    return {
      ...(typeof accountLabel === "string" && accountLabel ? { label: accountLabel } : {}),
      ...(typeof hostUrl === "string" && hostUrl ? { hostUrl } : {}),
    }
  } catch {
    // Unreadable is one more reason to offer it for clearing.
    return {}
  }
}

/** Undefined where the secret store cannot be looked through. */
export async function listStrandedGithubCredentials(
  deps: StrandedGithubDeps = {}
): Promise<StrandedGithubCredentials | undefined> {
  if (!githubCredentialsAreShared()) return undefined
  const store = createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE)
  const names = await (deps.names ?? storedNames)()
  const stored = names.filter((name) => /^(?:pat|app):./.test(name))
  if (!stored.length) return { credentials: [], unopenedProfiles: [] }
  const used = await githubCredentialsInUse()
  const unopenedProfiles: string[] = []
  const open = getActiveAccountId()
  const profiles = await (deps.profiles ?? localProfiles)()
  const known = new Set([open, ...profiles.map(({ id }) => id)])
  // A build that shares the secret store but not the list of profiles.
  for (const id of githubCredentialClaimants(names))
    if (!known.has(id))
      for (const name of (await readGithubCredentialClaims(store, id)) ?? []) used.add(name)
  for (const profile of profiles) {
    if (profile.id === open) continue
    const claims = await readGithubCredentialClaims(store, profile.id)
    if (claims) for (const name of claims) used.add(name)
    else unopenedProfiles.push(profile.displayName)
  }
  const credentials = await Promise.all(
    stored
      .filter((name) => !used.has(name))
      .map(async (id) => ({
        id,
        kind: id.startsWith("app:") ? ("app" as const) : ("token" as const),
        ...typedDetails(await store.load(id)),
      }))
  )
  // Without a leftover there is nothing the unopened profiles could be asked about.
  return { credentials, unopenedProfiles: credentials.length ? unopenedProfiles : [] }
}

/** Forgets the chosen credentials that are still unused now. Returns how many went. */
export async function clearStrandedGithubCredentials(
  ids: readonly string[],
  deps: StrandedGithubDeps = {}
): Promise<number> {
  const found = await listStrandedGithubCredentials(deps)
  if (!found) return 0
  if (found.unopenedProfiles.length) throw new StrandedCredentialsUncertain(found.unopenedProfiles)
  const store = createKeyringStore(GITHUB_CREDENTIAL_NAMESPACE)
  let cleared = 0
  try {
    for (const { id } of found.credentials) {
      if (!ids.includes(id)) continue
      await store.delete(id)
      cleared += 1
    }
  } finally {
    // What is gone is gone, also when the next one failed.
    if (cleared)
      await appendIntegrationAudit({
        pluginId: GITHUB_PLUGIN_ID,
        integrationId: GITHUB_INTEGRATION_ID,
        kind: "github.credentials.cleared",
        outcome: "succeeded",
        detail: { count: cleared },
      })
  }
  return cleared
}
