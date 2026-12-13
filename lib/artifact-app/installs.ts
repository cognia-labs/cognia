/**
 * Artifact App Installs in the account database, and the synchronous view of
 * which Artifacts are installed that the deletion guards read (ADR-0261 §1,
 * §7).
 *
 * The view is rebuilt from `artifactAppInstalls` whenever the active account
 * database changes and after every write this module makes. Until the first
 * read of a database finishes it is `null` — "unknown" — and the guards keep
 * every Artifact rather than guess.
 */
import { getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import {
  getActiveRuntimeTargetContext,
  LOCAL_HOST_TARGET_ID,
} from "@/lib/runtime/runtime-target-context"
import type { ArtifactAppInstall } from "@/types/artifact-app/install"

// One array per published view, so React's external-store reads stay stable.
let installList: readonly ArtifactAppInstall[] | null = null
let artifactIds: ReadonlySet<string> | null = null
let readSequence = 0
let detachDatabaseListener: (() => void) | null = null
const listeners = new Set<() => void>()

function publish(next: ArtifactAppInstall[] | null): void {
  installList = next ? [...next] : null
  artifactIds = next ? new Set(next.map((install) => install.artifactId)) : null
  for (const listener of [...listeners]) listener()
}

/**
 * Re-read every Install. A read that a newer one overtook is dropped, so a
 * database switch mid-read never publishes the old account's installs.
 */
export async function refreshInstalls(): Promise<void> {
  const sequence = ++readSequence
  // No IndexedDB at all (a headless test, a runtime without storage): there
  // is no account database, so nothing can be installed. Only a database that
  // exists but cannot be read leaves the answer unknown.
  if (typeof indexedDB === "undefined") {
    publish([])
    return
  }
  try {
    const rows = await getDb().artifactAppInstalls.toArray()
    if (sequence === readSequence) publish(rows)
  } catch {
    // A locked database answers nothing; the view stays unknown until it opens.
    if (sequence === readSequence) publish(null)
  }
}

/** Start following the active database. Idempotent. */
export function startInstallTracking(): void {
  if (detachDatabaseListener) return
  detachDatabaseListener = onActiveDatabaseChange(() => {
    readSequence += 1
    publish(null)
    void refreshInstalls()
  })
  void refreshInstalls()
}

/** For tests: forget the view and stop following the database. */
export function resetInstallTrackingForTests(): void {
  detachDatabaseListener?.()
  detachDatabaseListener = null
  readSequence += 1
  installList = null
  artifactIds = null
  listeners.clear()
}

/** The installed Artifacts, or `null` while unknown. */
export function installedArtifactIds(): ReadonlySet<string> | null {
  return artifactIds
}

/** Every Install, or `null` while unknown. The same array until the view changes. */
export function currentInstalls(): readonly ArtifactAppInstall[] | null {
  return installList
}

/** The Install of `artifactId` in the current view. */
export function currentInstallForArtifact(artifactId: string): ArtifactAppInstall | undefined {
  return installList?.find((install) => install.artifactId === artifactId)
}

export function subscribeInstalls(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getInstall(installId: string): Promise<ArtifactAppInstall | undefined> {
  return getDb().artifactAppInstalls.get(installId)
}

export function getInstallForArtifact(artifactId: string): Promise<ArtifactAppInstall | undefined> {
  return getDb().artifactAppInstalls.where("artifactId").equals(artifactId).first()
}

export function listInstalls(): Promise<ArtifactAppInstall[]> {
  return getDb().artifactAppInstalls.toArray()
}

/**
 * Installs exist only in the standalone (local) runtime target (ADR-0261 §8):
 * the desktop routing to its own local Host, which the account unlock records
 * as `LOCAL_HOST_TARGET_ID`. A client pointed at another Host, or a phone,
 * routes elsewhere and never installs; with no account unlocked there is no
 * target and nothing to install into.
 */
export function inStandaloneTarget(): boolean {
  return getActiveRuntimeTargetContext()?.targetId === LOCAL_HOST_TARGET_ID
}
