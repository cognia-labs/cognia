/**
 * Shared repo loader: reads one repository and writes it into the git store.
 * The shell's repository follower (which owns the fs watcher), every mutation
 * and a paired client's poll all come through here, so there is a single code
 * path that re-derives store state from the backend.
 *
 * At most one read of a repository runs at a time. A poll that finds one
 * running waits for its answer. Everybody else asks because something has just
 * changed, which a read already running may have missed, so they share the one
 * after it. Starting over instead, as this once did, means a repository that
 * takes longer to read than the interval between two polls never loads.
 */

import { gitSnapshot } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { asGitError } from "@cognia/plugin-contract/types/git/index"

interface RepoRead {
  startedAt: number
  done: Promise<void>
  /** The read that starts once this one ends. */
  next: Promise<void> | null
}

const reads = new Map<string, RepoRead>()

/** After this long a read is taken for lost, and nobody waits for it any more. */
const ABANDONED_AFTER_MS = 60_000

// Order of starting, so an abandoned read that answers after all is not written
// over the one that replaced it.
let started = 0
let written = 0

/** How many `loadGitRepo` calls of a repository are outstanding. */
const loading = new Map<string, number>()

/**
 * The human-readable part of a failed git call: the typed payload's `detail`
 * when the backend sent one, the thrown message otherwise. Shared by the
 * snapshot loader and every per-surface read (`useGitRead`).
 */
export function gitErrorDetail(error: unknown): string {
  return asGitError(error)?.detail ?? (error instanceof Error ? error.message : String(error))
}

function isCurrentRoot(rootDir: string): boolean {
  return useGitStore.getState().rootDir === rootDir
}

async function readRepo(rootDir: string): Promise<void> {
  const order = ++started
  const isNews = () => isCurrentRoot(rootDir) && order > written
  try {
    const snapshot = await gitSnapshot(rootDir)
    if (!isNews()) return
    written = order
    const store = useGitStore.getState()
    // A nested project directory belongs to the repository around it. Bind the
    // UI to the work-tree root the read found, so watcher paths and every
    // repo-relative mutation share the same coordinate system.
    const found = snapshot.repoState.rootDir
    if (snapshot.repoState.isRepo && found) {
      store.setRootDir(found, store.rootFolder ?? rootDir)
    }
    store.applySnapshot(snapshot)
    store.setLoadError(null)
  } catch (error) {
    if (isNews()) useGitStore.getState().setLoadError(gitErrorDetail(error))
    throw error
  }
}

function startRead(rootDir: string): Promise<void> {
  const read: RepoRead = { startedAt: Date.now(), done: Promise.resolve(), next: null }
  read.done = readRepo(rootDir).finally(() => {
    if (reads.get(rootDir) === read) reads.delete(rootDir)
  })
  reads.set(rootDir, read)
  return read.done
}

function runningRead(rootDir: string): RepoRead | null {
  const read = reads.get(rootDir)
  return read && Date.now() - read.startedAt < ABANDONED_AFTER_MS ? read : null
}

function joinRead(rootDir: string): Promise<void> {
  return runningRead(rootDir)?.done ?? startRead(rootDir)
}

/** An answer that is no older than this call. */
function freshRead(rootDir: string): Promise<void> {
  const running = runningRead(rootDir)
  if (!running) return startRead(rootDir)
  // Joining is right by then: whatever runs started after this call.
  running.next ??= running.done.then(
    () => joinRead(rootDir),
    () => joinRead(rootDir)
  )
  return running.next
}

/** Load a repository the person is waiting for. */
export async function loadGitRepo(rootDir: string | null): Promise<void> {
  if (!rootDir) {
    const store = useGitStore.getState()
    store.applySnapshot(null)
    store.setLoadError(null)
    store.setLoadingStatus(false)
    return
  }
  if (!isCurrentRoot(rootDir)) return
  useGitStore.getState().setLoadingStatus(true)
  useGitStore.getState().setLoadError(null)
  loading.set(rootDir, (loading.get(rootDir) ?? 0) + 1)
  try {
    await freshRead(rootDir)
  } finally {
    const left = (loading.get(rootDir) ?? 1) - 1
    if (left > 0) loading.set(rootDir, left)
    else {
      loading.delete(rootDir)
      if (isCurrentRoot(rootDir)) useGitStore.getState().setLoadingStatus(false)
    }
  }
}

/** Read again after something changed, without showing that as loading. */
export async function refreshGitStatus(rootDir: string | null): Promise<void> {
  if (!rootDir || !isCurrentRoot(rootDir)) return
  await freshRead(rootDir)
}

/** Look again because time has passed. Never more than one read at a time. */
export async function pollGitRepo(rootDir: string | null): Promise<void> {
  if (!rootDir || !isCurrentRoot(rootDir)) return
  await joinRead(rootDir)
}
