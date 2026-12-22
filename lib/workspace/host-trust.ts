/**
 * Workspace trust, as the Host decides it (ADR-0040, 2026-11-24 amendment,
 * D09, D23, T01, T04).
 *
 * The Host keeps one trust file (`~/.cognia/trusted-folders.json`) that the
 * desktop, the CLI and every agent tool call read. This module is the
 * renderer's only door to it: the `workspace_trust_*` commands, sent to the
 * Host the work runs on (`callHostAdmin("execution", …)`), so a desktop asks
 * itself, a desktop driving a remote Host asks that Host explicitly (the
 * routing transport refuses an ambiguous host-admin call), and a paired owner
 * device asks the Host it is paired with.
 *
 * A Host that cannot answer — no Host at all in a plain browser, a paired device
 * without owner standing, a broken trust file — reads as restricted. Trust is
 * never assumed on this side; the sidecar's per-call gate is the enforcement,
 * and these answers only decide what the UI offers and what a send declares.
 */
import { callHostAdmin, hostAdminTransport } from "@/lib/tauri/host-admin-target"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"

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
  /**
   * That entry's grant id. An approval made inside the folder is bound to it,
   * so withdrawing trust and granting it again starts without the old ones.
   */
  grant?: string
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
  /**
   * Trusted folders on machines this Host reaches over SSH, as remote keys
   * (`./remote-trust.ts`). Absent when there are none.
   */
  remotes?: string[]
  /** Each entry's grant id; a revocation and a new grant change it. */
  grants?: Record<string, string>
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

/** A trust command, sent to the Host the work runs on. */
function hostCall<T>(name: string, args: Record<string, unknown>): Promise<T> {
  return callHostAdmin<T>("execution", name, args)
}

function unanswered(path: string, error: unknown): HostTrustStatus {
  return {
    path,
    canonical: path,
    root: path,
    enforce: true,
    restricted: true,
    error: message(error),
  }
}

/** The most folders one `workspace_trust_status_list` call takes (`TRUST_STATUS_LIST_MAX`). */
export const HOST_TRUST_LIST_MAX = 256

/** Hosts found to predate `workspace_trust_status_list`; asked folder by folder. */
const hostsWithoutStatusList = new WeakSet<Transport>()

async function askOne(host: Transport, path: string): Promise<HostTrustStatus> {
  try {
    return await host.call<HostTrustStatus>("workspace_trust_status", { path })
  } catch (error) {
    return unanswered(path, error)
  }
}

/** One verdict per path, in order. Never rejects. */
async function askMany(host: Transport, paths: readonly string[]): Promise<HostTrustStatus[]> {
  if (paths.length > 1 && !hostsWithoutStatusList.has(host)) {
    try {
      const listed = await host.call<HostTrustStatus[]>("workspace_trust_status_list", {
        paths: [...paths],
      })
      return paths.map((path, index) =>
        listed[index]?.path === path
          ? listed[index]
          : unanswered(path, "the Host did not answer for this folder")
      )
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "unknown_command") {
        return paths.map((path) => unanswered(path, error))
      }
      hostsWithoutStatusList.add(host)
    }
  }
  return Promise.all(paths.map((path) => askOne(host, path)))
}

interface StatusQuestion {
  answer: Promise<HostTrustStatus>
  settle: (status: HostTrustStatus) => void
}

/** Folders asked about in this tick, by the Host each question is for. */
const questions = new Map<Transport, Map<string, StatusQuestion>>()

function askQuestions(host: Transport): void {
  const asked = [...(questions.get(host) ?? new Map<string, StatusQuestion>())]
  questions.delete(host)
  for (let start = 0; start < asked.length; start += HOST_TRUST_LIST_MAX) {
    const part = asked.slice(start, start + HOST_TRUST_LIST_MAX)
    void askMany(
      host,
      part.map(([path]) => path)
    ).then((statuses) => part.forEach(([, question], index) => question.settle(statuses[index]!)))
  }
}

/**
 * The Host's verdict for `path`; an unanswered question is restricted.
 *
 * Questions asked in the same tick go to the Host as one: a view of many
 * workspaces asks about every root at once, and one call per root made opening
 * it cost a round trip each.
 */
export function getHostTrustStatus(path: string): Promise<HostTrustStatus> {
  // Resolved now: the Host selected when the question was asked answers it.
  const host = hostAdminTransport("execution")
  let batch = questions.get(host)
  if (!batch) {
    batch = new Map()
    questions.set(host, batch)
    queueMicrotask(() => askQuestions(host))
  }
  const pending = batch.get(path)
  if (pending) return pending.answer
  let settle!: StatusQuestion["settle"]
  const answer = new Promise<HostTrustStatus>((resolve) => {
    settle = resolve
  })
  batch.set(path, { answer, settle })
  return answer
}

/** Whether the Host lets project content run in `path`. */
export async function isHostTrusted(
  path: string,
  observe?: (status: HostTrustStatus) => void
): Promise<boolean> {
  if (!path.trim()) return false
  const status = await getHostTrustStatus(path)
  observe?.(status)
  return !status.restricted
}

/** The Host's trust file; throws when the Host cannot be asked. */
export function getHostTrustListing(): Promise<HostTrustListing> {
  return hostCall<HostTrustListing>("workspace_trust_get", {})
}

/**
 * How often a watched Host's trust file is read again for a change made
 * somewhere else: the CLI, another device, another window. Agent tool calls
 * ask at every call; this bounds how long a long-lived consumer (the editor's
 * language servers) can keep running on a revoked folder. A window coming back
 * to the foreground reads it at once.
 */
export const HOST_TRUST_WATCH_MS = 10_000

const changeListeners = new Set<() => void>()
let changeCount = 0
let changedFolders: readonly string[] | undefined
/** Missing detail or skipped revisions mean the whole decision set changed. */
export function hostTrustChangedFolders(previous: number) {
  return previous === changeCount - 1 ? changedFolders : undefined
}

/** The trust file as last read for the current Host; `undefined` before the first read. */
let lastListing: HostTrustListing | null | undefined
/** Bumped on a Host switch and on this app's own changes, so an older read is dropped. */
let watchGeneration = 0
let stopWatching: (() => void) | null = null

function notifyChange(paths?: readonly string[]): void {
  changedFolders = paths
  changeCount += 1
  for (const listener of [...changeListeners]) {
    try {
      listener()
    } catch {
      // A listener's failure is its own; the change happened.
    }
  }
}

/** What a reader can tell apart: every entry, its grant id, the switch and the error. */
function revisionOf(listing: HostTrustListing | null): string {
  if (!listing) return "unreachable"
  return JSON.stringify([
    listing.enforce,
    listing.folders,
    Object.entries(listing.grants ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    listing.error ?? null,
  ])
}

/**
 * Read the Host's trust file and tell listeners when it changed since the last
 * read. The first read after a Host switch or this app's own change only
 * records where things stand: the listeners already heard about those.
 */
export async function checkHostTrustNow(): Promise<void> {
  const generation = watchGeneration
  const listing = await getHostTrustListing().catch(() => null)
  if (generation !== watchGeneration) return
  const previous = lastListing
  lastListing = listing
  if (previous === undefined || revisionOf(previous) === revisionOf(listing)) return
  if (
    !previous ||
    !listing ||
    previous.error ||
    listing.error ||
    previous.enforce !== listing.enforce
  ) {
    notifyChange()
    return
  }
  const was = new Set(previous.folders)
  const current = new Set(listing.folders)
  notifyChange(
    [...new Set([...was, ...current])].filter(
      (path) =>
        was.has(path) !== current.has(path) || previous.grants?.[path] !== listing.grants?.[path]
    )
  )
}

function startWatching(): () => void {
  lastListing = undefined
  void checkHostTrustNow()
  const timer = setInterval(() => void checkHostTrustNow(), HOST_TRUST_WATCH_MS)
  const onVisible = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      void checkHostTrustNow()
    }
  }
  const hasWindow = typeof window !== "undefined"
  if (hasWindow) {
    window.addEventListener("focus", onVisible)
    document.addEventListener("visibilitychange", onVisible)
  }
  // Another Host answers every question from now on.
  const stopRouting = subscribeActiveRemoteTransport(() => {
    watchGeneration += 1
    lastListing = undefined
    notifyChange()
    void checkHostTrustNow()
  })
  return () => {
    clearInterval(timer)
    if (hasWindow) {
      window.removeEventListener("focus", onVisible)
      document.removeEventListener("visibilitychange", onVisible)
    }
    stopRouting()
  }
}

/**
 * Hear about trust changes, so a view or a long-lived consumer (the editor LSP
 * plane) can ask again: this app's own grants and revocations at once, a
 * change made elsewhere — the CLI, another device, another window — within
 * {@link HOST_TRUST_WATCH_MS} (or when the window comes back), and a switch to
 * another Host. The Host's file is watched only while someone listens.
 */
export function onHostTrustChange(listener: () => void): () => void {
  changeListeners.add(listener)
  if (!stopWatching) stopWatching = startWatching()
  return () => {
    changeListeners.delete(listener)
    if (changeListeners.size === 0 && stopWatching) {
      stopWatching()
      stopWatching = null
    }
  }
}

/**
 * How many trust changes this app has made: the snapshot for
 * `useSyncExternalStore(onHostTrustChange, hostTrustVersion)`, so a view that
 * derives anything from trust re-reads after a grant or a revocation.
 */
export function hostTrustVersion(): number {
  return changeCount
}

async function changing<T>(
  change: Promise<T>,
  paths?: (result: T) => string[] | undefined
): Promise<T> {
  const result = await change
  // Listeners hear this change now; the watcher's next read only records it.
  watchGeneration += 1
  lastListing = undefined
  notifyChange(paths?.(result))
  if (stopWatching) void checkHostTrustNow()
  return result
}

/** Trust `path` on the Host (its repository root when it is in one). */
export function grantHostTrust(path: string): Promise<HostTrustStatus> {
  return changing(hostCall<HostTrustStatus>("workspace_trust_grant", { path }), (result) =>
    result.root ? [result.root] : undefined
  )
}

/** Withdraw the Host's trust from `path`: every entry covering it goes. */
export function revokeHostTrust(path: string): Promise<HostTrustRevocation> {
  return changing(
    hostCall<HostTrustRevocation>("workspace_trust_revoke", { path }),
    (result) => result.removed
  )
}

/** Switch trust enforcement for every runner on the Host. */
export function setHostTrustEnforced(enforce: boolean): Promise<HostTrustListing> {
  return changing(hostCall<HostTrustListing>("workspace_trust_set_enforce", { enforce }))
}
