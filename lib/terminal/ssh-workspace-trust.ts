/**
 * Workspace trust for a lightweight SSH workspace (ADR-0082 D1.2, amended by
 * ADR-0235): which key the Host's trust file holds it under, and what that
 * file says about it right now.
 *
 * The key is the SSH profile, the host keys this desktop has pinned for that
 * server, and the remote root (`lib/workspace/remote-trust.ts`). The host keys
 * are read from `known_hosts` at EVERY question, never remembered from when
 * the workspace was opened: a re-trusted, changed key must spell a different
 * key at once, so the grant made under the old one stops covering the folder
 * and the person is asked again.
 */

import type { HostTrustStatus } from "@/lib/workspace/host-trust"
import {
  getRemoteTrustStatus,
  grantRemoteTrust,
  remoteTrustKey,
  revokeRemoteTrust,
} from "@/lib/workspace/remote-trust"

import { listSshHostKeys, type TrustedSshHostKey } from "./ssh-host-key"
import type { SshHostProfile } from "./ssh-profiles"

/**
 * Where a remote workspace stands.
 *
 * - `trusted`: writes and remote commands may run.
 * - `restricted`: the folder is not trusted; listing and reading only.
 * - `unpinned`: this desktop has no host key for the server yet, so there is
 *   no key to trust it under. Connecting once pins it (SFTP and the terminal
 *   both learn a first key); until then the workspace is restricted.
 * - `unavailable`: the Host or `known_hosts` could not be asked; restricted.
 */
export type RemoteWorkspaceTrustState = "trusted" | "restricted" | "unpinned" | "unavailable"

export interface RemoteWorkspaceTrust {
  state: RemoteWorkspaceTrustState
  /** The trust key, when the host keys could be read. */
  key: string | null
  /** The fingerprints the key was built from. */
  fingerprints: readonly string[]
  /** Why the state is `unavailable` (or the Host's own reason). */
  error?: string
}

export interface SshWorkspaceTrustDeps {
  listHostKeys: () => Promise<readonly TrustedSshHostKey[]>
  status: (key: string) => Promise<HostTrustStatus>
  grant: (key: string) => Promise<HostTrustStatus>
  revoke: (key: string) => Promise<{ removed: string[] }>
}

export const DEFAULT_SSH_WORKSPACE_TRUST_DEPS: SshWorkspaceTrustDeps = {
  listHostKeys: () => listSshHostKeys(),
  status: (key) => getRemoteTrustStatus(key),
  grant: (key) => grantRemoteTrust(key),
  revoke: (key) => revokeRemoteTrust(key),
}

/** The fingerprints this desktop has pinned for the profile's server, sorted. */
export function pinnedHostKeyFingerprints(
  profile: Pick<SshHostProfile, "host" | "port">,
  keys: readonly TrustedSshHostKey[]
): string[] {
  const host = profile.host.trim().toLowerCase()
  const port = profile.port || 22
  return [
    ...new Set(
      keys
        .filter((key) => key.host.trim().toLowerCase() === host && key.port === port)
        .map((key) => key.fingerprint)
    ),
  ].sort()
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The trust key for the folder as of now, or why there is none. */
async function currentKey(
  profile: SshHostProfile,
  remoteRoot: string,
  deps: SshWorkspaceTrustDeps
): Promise<Omit<RemoteWorkspaceTrust, "state"> & { state?: RemoteWorkspaceTrustState }> {
  let keys: readonly TrustedSshHostKey[]
  try {
    keys = await deps.listHostKeys()
  } catch (error) {
    return { state: "unavailable", key: null, fingerprints: [], error: message(error) }
  }
  const fingerprints = pinnedHostKeyFingerprints(profile, keys)
  if (fingerprints.length === 0) return { state: "unpinned", key: null, fingerprints }
  try {
    return {
      key: remoteTrustKey({
        profileId: profile.id,
        hostKeyFingerprints: fingerprints,
        remoteRoot,
      }),
      fingerprints,
    }
  } catch (error) {
    return { state: "unavailable", key: null, fingerprints, error: message(error) }
  }
}

/** What the Host's trust file says about the folder, asked now. */
export async function resolveRemoteWorkspaceTrust(
  profile: SshHostProfile,
  remoteRoot: string,
  deps: SshWorkspaceTrustDeps = DEFAULT_SSH_WORKSPACE_TRUST_DEPS
): Promise<RemoteWorkspaceTrust> {
  const current = await currentKey(profile, remoteRoot, deps)
  if (current.state || !current.key) {
    return { ...current, state: current.state ?? "unavailable" }
  }
  const status = await deps.status(current.key)
  if (status.error) {
    return {
      state: "unavailable",
      key: current.key,
      fingerprints: current.fingerprints,
      error: status.error,
    }
  }
  return {
    state: status.restricted ? "restricted" : "trusted",
    key: current.key,
    fingerprints: current.fingerprints,
  }
}

/** Why a trust change could not be made. */
export class RemoteWorkspaceTrustChangeError extends Error {
  readonly code: "unpinned" | "unavailable"
  constructor(code: "unpinned" | "unavailable", detail?: string) {
    super(
      code === "unpinned"
        ? "this desktop has not pinned a host key for the server yet"
        : `the trust file could not be changed${detail ? `: ${detail}` : ""}`
    )
    this.name = "RemoteWorkspaceTrustChangeError"
    this.code = code
  }
}

/** Trust the folder, and everything below it, under the host keys pinned now. */
export async function trustRemoteWorkspace(
  profile: SshHostProfile,
  remoteRoot: string,
  deps: SshWorkspaceTrustDeps = DEFAULT_SSH_WORKSPACE_TRUST_DEPS
): Promise<RemoteWorkspaceTrust> {
  const current = await currentKey(profile, remoteRoot, deps)
  if (!current.key) {
    throw new RemoteWorkspaceTrustChangeError(
      current.state === "unpinned" ? "unpinned" : "unavailable",
      current.error
    )
  }
  const status = await deps.grant(current.key)
  return {
    state: status.restricted ? "restricted" : "trusted",
    key: current.key,
    fingerprints: current.fingerprints,
    ...(status.error ? { error: status.error } : {}),
  }
}

/** Withdraw trust from the folder: every entry covering it, under the keys pinned now, goes. */
export async function revokeRemoteWorkspaceTrust(
  profile: SshHostProfile,
  remoteRoot: string,
  deps: SshWorkspaceTrustDeps = DEFAULT_SSH_WORKSPACE_TRUST_DEPS
): Promise<string[]> {
  const current = await currentKey(profile, remoteRoot, deps)
  if (!current.key) {
    throw new RemoteWorkspaceTrustChangeError(
      current.state === "unpinned" ? "unpinned" : "unavailable",
      current.error
    )
  }
  return (await deps.revoke(current.key)).removed
}
