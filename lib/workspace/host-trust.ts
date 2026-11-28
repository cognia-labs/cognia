/**
 * Workspace trust, as the Host decides it (ADR-0040, 2026-11-24 amendment,
 * D07–D09, D23, T01, T04).
 *
 * The Host keeps one trust file (`~/.cognia/trusted-folders.json`) that the
 * desktop, the CLI and every agent tool call read. This module is the
 * renderer's only door to it: the `workspace_trust_*` commands, over the
 * routing transport, so a desktop asks itself, a desktop driving a remote Host
 * asks that Host, and a paired owner device asks the Host it is paired with.
 *
 * A Host that cannot answer — no Host at all in a plain browser, a paired device
 * without owner standing, a broken trust file — reads as restricted. Trust is
 * never assumed on this side; the sidecar's per-call gate is the enforcement,
 * and these answers only decide what the UI offers and what a send declares.
 */
import { transport } from "@/lib/tauri"

/** What the Host says about one folder (`cognia_hooks::trust::TrustStatus`). */
export interface HostTrustStatus {
  /** The path as asked. */
  path: string
  /** Its real path on the Host. */
  canonical: string
  /** The folder a grant records: its repository root, else the folder. */
  root: string
  /** The trust entry that covers it. */
  matched?: string
  /** Whether the Host enforces trust at all (Settings → Workspace trust, D23). */
  enforce: boolean
  /** Project content may not run here. */
  restricted: boolean
  /** Why the Host could not tell; the folder is restricted. */
  error?: string
}

/** The Host's trust file (`cognia_hooks::trust::TrustListing`). */
export interface HostTrustListing {
  /** Where the file lives on the Host. */
  file: string
  enforce: boolean
  folders: string[]
  /** Why the file cannot be used; every folder is restricted until fixed. */
  error?: string
}

/** What a revocation removed, and the folder's standing after it. */
export interface HostTrustRevocation {
  removed: string[]
  status: HostTrustStatus
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The Host's verdict for `path`; an unanswered question is restricted. */
export async function getHostTrustStatus(path: string): Promise<HostTrustStatus> {
  try {
    return await transport.call<HostTrustStatus>("workspace_trust_status", { path })
  } catch (error) {
    return {
      path,
      canonical: path,
      root: path,
      enforce: true,
      restricted: true,
      error: message(error),
    }
  }
}

/** Whether the Host lets project content run in `path`. */
export async function isHostTrusted(path: string): Promise<boolean> {
  if (!path.trim()) return false
  return !(await getHostTrustStatus(path)).restricted
}

/** The Host's trust file; throws when the Host cannot be asked. */
export function getHostTrustListing(): Promise<HostTrustListing> {
  return transport.call<HostTrustListing>("workspace_trust_get", {})
}

const changeListeners = new Set<() => void>()
let changeCount = 0

/**
 * Hear about trust changes this app made, so a view or a long-lived consumer
 * (the editor LSP plane) can ask again. A change made elsewhere — the CLI,
 * another device — is seen at the next ask; agent tool calls ask every time.
 */
export function onHostTrustChange(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

/**
 * How many trust changes this app has made: the snapshot for
 * `useSyncExternalStore(onHostTrustChange, hostTrustVersion)`, so a view that
 * derives anything from trust re-reads after a grant or a revocation.
 */
export function hostTrustVersion(): number {
  return changeCount
}

async function changing<T>(change: Promise<T>): Promise<T> {
  const result = await change
  changeCount += 1
  for (const listener of [...changeListeners]) {
    try {
      listener()
    } catch {
      // A listener's failure is its own; the change happened.
    }
  }
  return result
}

/** Trust `path` on the Host (its repository root when it is in one). */
export function grantHostTrust(path: string): Promise<HostTrustStatus> {
  return changing(transport.call<HostTrustStatus>("workspace_trust_grant", { path }))
}

/** Withdraw the Host's trust from `path`: every entry covering it goes. */
export function revokeHostTrust(path: string): Promise<HostTrustRevocation> {
  return changing(transport.call<HostTrustRevocation>("workspace_trust_revoke", { path }))
}

/** Switch trust enforcement for every runner on the Host (D23). */
export function setHostTrustEnforced(enforce: boolean): Promise<HostTrustListing> {
  return changing(transport.call<HostTrustListing>("workspace_trust_set_enforce", { enforce }))
}
