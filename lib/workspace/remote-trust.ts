/**
 * Workspace trust for a folder on a machine this desktop reaches over SSH: the
 * lightweight SSH workspace (ADR-0082 D1.2, amended by ADR-0235).
 *
 * The Host's one trust file (`./host-trust.ts`, ADR-0040) keeps these too, as
 * remote keys in its `remotes` list (`crates/cognia-hooks/src/trust/remote.rs`):
 *
 *   ssh-remote://<profile>/<fingerprints>/<path below />
 *
 * The key names the SSH profile, the sorted set of host-key fingerprints this
 * desktop has pinned for that server, and the folder's normalized POSIX path.
 * A grant covers the folder and everything below it; a changed host key spells
 * a different key, so the old grant stops covering it and the person is asked
 * again. The same `workspace_trust_*` commands answer for a remote key as for a
 * local path.
 *
 * Asked of THIS desktop's Host (`callHostAdmin("self", …)`), whichever remote
 * Host the window drives: the SSH profile, its keyring entry and its pinned
 * host keys all live here, and so does the connection the workspace runs on.
 *
 * A question the Host cannot answer reads as restricted, as it does for a local
 * folder. Enforcement does not live here: `lib/terminal/lightweight-ssh-workspace.ts`
 * asks at every remote write and command, and these answers only decide what
 * the UI shows.
 */
import { callHostAdmin } from "@/lib/tauri/host-admin-target"

import {
  onHostTrustChange,
  type HostTrustListing,
  type HostTrustRevocation,
  type HostTrustStatus,
} from "./host-trust"

/** Must match `SCHEME` in `crates/cognia-hooks/src/trust/remote.rs`. */
export const REMOTE_TRUST_SCHEME = "ssh-remote://"

/** What a remote trust key is built from. */
export interface RemoteTrustTarget {
  profileId: string
  /** Every host-key fingerprint pinned for the server; order does not matter. */
  hostKeyFingerprints: readonly string[]
  /** An absolute POSIX path; normalized here. */
  remoteRoot: string
}

/** A remote key read back, for display. */
export interface ParsedRemoteTrustKey {
  profileId: string
  hostKeyFingerprints: string[]
  remoteRoot: string
}

/** Why a remote key cannot be built. */
export class RemoteTrustKeyError extends Error {
  readonly code = "remote_trust_key_invalid"
  constructor(message: string) {
    super(message)
    this.name = "RemoteTrustKeyError"
  }
}

/**
 * The normalized form of an absolute POSIX path: `/`, or `/a/b` with no empty,
 * `.` or trailing segments. `null` for a relative path or one with a `..`
 * segment: a path the remote machine resolved never carries one, and resolving
 * it lexically here would describe a folder nobody asked the machine about.
 */
export function normalizeRemoteRoot(path: string): string | null {
  if (!path.startsWith("/")) return null
  const parts: string[] = []
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") return null
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null
    parts.push(segment)
  }
  return `/${parts.join("/")}`
}

/** `child` is `root` or below it, both normalized. */
export function isRemotePathWithin(root: string, child: string): boolean {
  if (root === "/") return child.startsWith("/")
  return child === root || child.startsWith(`${root}/`)
}

function encode(component: string): string {
  return component.replace(/%/g, "%25").replace(/\//g, "%2F")
}

function decode(component: string): string | null {
  let out = ""
  for (let index = 0; index < component.length; index += 1) {
    const char = component[index]!
    if (char !== "%") {
      out += char
      continue
    }
    const code = component.slice(index + 1, index + 3).toLowerCase()
    if (code === "25") out += "%"
    else if (code === "2f") out += "/"
    else return null
    index += 2
  }
  return out
}

/** The canonical set of fingerprints: trimmed, unique, sorted, comma-joined. */
function fingerprintSet(fingerprints: readonly string[]): string {
  return [...new Set(fingerprints.map((value) => value.trim()).filter(Boolean))].sort().join(",")
}

/** The trust key for one remote folder. Throws {@link RemoteTrustKeyError}. */
export function remoteTrustKey(target: RemoteTrustTarget): string {
  const profile = target.profileId.trim()
  if (!profile) throw new RemoteTrustKeyError("no SSH profile")
  const fingerprints = fingerprintSet(target.hostKeyFingerprints)
  if (!fingerprints) throw new RemoteTrustKeyError("no pinned host key")
  const root = normalizeRemoteRoot(target.remoteRoot)
  if (!root) throw new RemoteTrustKeyError(`not an absolute remote path: ${target.remoteRoot}`)
  return `${REMOTE_TRUST_SCHEME}${encode(profile)}/${encode(fingerprints)}/${root.slice(1)}`
}

/** Whether a trust-file entry is a remote key rather than a local path. */
export function isRemoteTrustKey(entry: string): boolean {
  return entry.startsWith(REMOTE_TRUST_SCHEME)
}

/** A remote key's parts, or `null` when it is not one or cannot be read. */
export function parseRemoteTrustKey(entry: string): ParsedRemoteTrustKey | null {
  if (!isRemoteTrustKey(entry)) return null
  const rest = entry.slice(REMOTE_TRUST_SCHEME.length)
  const first = rest.indexOf("/")
  if (first < 0) return null
  const second = rest.indexOf("/", first + 1)
  if (second < 0) return null
  const profileId = decode(rest.slice(0, first))
  const fingerprints = decode(rest.slice(first + 1, second))
  const remoteRoot = normalizeRemoteRoot(`/${rest.slice(second + 1)}`)
  if (!profileId || !fingerprints || !remoteRoot) return null
  return { profileId, hostKeyFingerprints: fingerprints.split(","), remoteRoot }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const listeners = new Set<() => void>()
let version = 0

function notify(): void {
  version += 1
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // A listener's failure is its own; the change happened.
    }
  }
}

/**
 * Hear about remote trust changes: this app's own grants and revocations at
 * once, and every change the Host trust watcher notices (a remote entry's grant
 * id is in the file's grant map, so a revocation elsewhere changes it).
 */
export function onRemoteTrustChange(listener: () => void): () => void {
  listeners.add(listener)
  const stopHost = onHostTrustChange(listener)
  return () => {
    listeners.delete(listener)
    stopHost()
  }
}

/** Snapshot for `useSyncExternalStore(onRemoteTrustChange, remoteTrustVersion)`. */
export function remoteTrustVersion(): number {
  return version
}

/** This desktop's verdict for a remote key; an unanswered question is restricted. */
export async function getRemoteTrustStatus(key: string): Promise<HostTrustStatus> {
  try {
    return await callHostAdmin<HostTrustStatus>("self", "workspace_trust_status", { path: key })
  } catch (error) {
    return {
      path: key,
      canonical: key,
      root: key,
      enforce: true,
      restricted: true,
      error: message(error),
    }
  }
}

/** Trust a remote folder, and everything below it, on this desktop. */
export async function grantRemoteTrust(key: string): Promise<HostTrustStatus> {
  const status = await callHostAdmin<HostTrustStatus>("self", "workspace_trust_grant", {
    path: key,
  })
  notify()
  return status
}

/** Withdraw this desktop's trust from a remote folder: every entry covering it goes. */
export async function revokeRemoteTrust(key: string): Promise<HostTrustRevocation> {
  const revocation = await callHostAdmin<HostTrustRevocation>("self", "workspace_trust_revoke", {
    path: key,
  })
  notify()
  return revocation
}

/** This desktop's trust file, for listing its remote entries. Throws when unanswered. */
export function getSelfTrustListing(): Promise<HostTrustListing> {
  return callHostAdmin<HostTrustListing>("self", "workspace_trust_get", {})
}
