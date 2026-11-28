/**
 * The artifact store's view of which Artifacts are installed as Artifact Apps
 * (ADR-0261 §7). The store's deletion paths — `deleteArtifact`,
 * `deleteArtifacts`, `clearSessionData`, `purgeProject` — keep an installed
 * Artifact rather than delete it, so a background cleanup, an orphan purge or
 * a plugin can never take an app's source away. A person deleting it on
 * purpose is asked first and uninstalls the app, which lifts the protection.
 *
 * The set comes from the `artifact-installs` port (`artifact-app` provides
 * it). With no provider nothing is installed, so nothing is protected. Once
 * the provider is loaded but has not read the account database yet, the
 * answer is unknown and every Artifact is kept.
 *
 * The provider is loaded at boot by `artifact-app`'s main-window effect, so
 * by the time anything deletes, the port is there. A read before that kicks
 * the load and answers from what is known: nothing installed.
 */
import { loadPort, readPort } from "@/lib/modules/ports"

/** Whether `artifactId` must be kept because an app runs it (or it may). */
export function isArtifactProtected(artifactId: string): boolean {
  const port = readPort("artifact-installs")
  if (port === undefined) {
    void loadPort("artifact-installs").catch(() => undefined)
    return false
  }
  if (port === null) return false
  const ids = port.protectedArtifactIds()
  return ids === null || ids.has(artifactId)
}

/** The members of `artifactIds` that must be kept. */
export function protectedAmong(artifactIds: Iterable<string>): Set<string> {
  const kept = new Set<string>()
  for (const id of artifactIds) if (isArtifactProtected(id)) kept.add(id)
  return kept
}
