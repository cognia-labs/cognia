/**
 * The keys workflow steps send, in the secret store of this machine: the desktop's
 * own store, the service store of a headless Host, Keychain or Keystore on a
 * phone, and the Browser Vault or device-wrapped IndexedDB in a browser.
 *
 * Each belongs to one site. `getHttpCredential` returns both, and only
 * `stored-key-resolver.ts` reads them for a run: it compares the site with the
 * address the step calls.
 */

import { nanoid } from "nanoid"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  createKeyringStore,
  createLocalKeyringStore,
  type KeyringStore,
} from "@/lib/credentials/keyring-store"
import { isHeadlessHost } from "@/lib/platform/detect"
import {
  createWebProviderSecretStore,
  deleteWebSecretsByPrefix,
} from "@/lib/settings/web-provider-secret-store"
import { isCapacitor, isTauri } from "@/lib/tauri"

import {
  HTTP_CREDENTIAL_NAMESPACE,
  httpCredentialProblem,
  isHttpCredentialId,
  type HttpCredential,
} from "./http-credential"

const VAULT_PREFIX = `keyring:${HTTP_CREDENTIAL_NAMESPACE}:`
const accountPrefix = (accountId: string) => `workflow-http:${accountId}:`

function hasNativeStore(): boolean {
  return isTauri() || isHeadlessHost() || isCapacitor()
}

function hasWebStore(): boolean {
  return typeof indexedDB !== "undefined" && Boolean(globalThis.crypto?.subtle)
}

function createStore(accountId = getActiveAccountId()): KeyringStore {
  // Pinned to this process: the routed transport may point at another Host.
  if (isTauri()) return createLocalKeyringStore(HTTP_CREDENTIAL_NAMESPACE)
  if (hasNativeStore() || !hasWebStore()) return createKeyringStore(HTTP_CREDENTIAL_NAMESPACE)
  const store = createWebProviderSecretStore(undefined, {
    vaultPrefix: VAULT_PREFIX,
    accountIdForName: (name) => name.split(":")[1],
  })
  const scoped = (id: string) => `${accountPrefix(accountId)}${id}`
  return {
    save: (id, value) => store.save(scoped(id), value),
    load: (id) => store.load(scoped(id)),
    delete: (id) => store.delete(scoped(id)),
  }
}

export function newHttpCredentialId(): string {
  return `wfcred_${nanoid()}`
}

function assertId(id: string): void {
  if (!isHttpCredentialId(id)) throw new Error("Not the id of a workflow HTTP credential")
}

export async function saveHttpCredential(id: string, credential: HttpCredential): Promise<void> {
  assertId(id)
  const { value, origin } = credential
  const problem = httpCredentialProblem(credential)
  if (problem) throw new Error(`The credential has no usable ${problem}`)
  await createStore().save(id, JSON.stringify({ value, origin }))
}

export async function getHttpCredential(id: string): Promise<HttpCredential | undefined> {
  if (!isHttpCredentialId(id)) return undefined
  const stored = await createStore().load(id)
  if (stored === null) return undefined
  const { value, origin } = JSON.parse(stored) as HttpCredential
  return { value, origin }
}

export async function deleteHttpCredential(id: string): Promise<void> {
  assertId(id)
  await createStore().delete(id)
}

export interface HttpCredentialStatus {
  id: string
  origin: string
}

/** Which of `ids` have a key here, and the site of each. Never the key. */
export async function listHttpCredentials(ids: readonly string[]): Promise<HttpCredentialStatus[]> {
  const found = await Promise.all(
    ids.map(async (id) => {
      const credential = await getHttpCredential(id)
      return credential ? [{ id, origin: credential.origin }] : []
    })
  )
  return found.flat()
}

/** Remove the keys `ids` of an account, and answer the ones that are still there. */
export async function eraseHttpCredentials(
  ids: readonly string[],
  accountId: string
): Promise<string[]> {
  const store = createStore(accountId)
  const results = await Promise.allSettled(ids.map((id) => store.delete(id)))
  return ids.filter((_, index) => results[index].status === "rejected")
}

/**
 * Drop every key a browser holds for `accountId`, whether or not a workflow
 * still names it. False on a native store, which cannot be enumerated.
 */
export async function purgeWebHttpCredentials(accountId: string): Promise<boolean> {
  if (hasNativeStore()) return false
  if (hasWebStore()) {
    await deleteWebSecretsByPrefix(accountPrefix(accountId), {
      vaultPrefix: VAULT_PREFIX,
      localAccountId: accountId,
    })
  }
  return true
}
