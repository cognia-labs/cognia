/**
 * Which publications open Artifact App windows run right now, as the main
 * window that launched them knows it (ADR-0261 §2). Publication retention
 * keeps these: a window keeps the publication it launched with even after a
 * newer one is published or a rollback moves the pointer away.
 *
 * Rust holds the authoritative run leases; this mirror is filled by the launch
 * host when a window opens and emptied when Rust reports it closed.
 */
const running = new Map<string, { artifactId: string; publicationId: string }>()

export function recordRunningWindow(
  installId: string,
  artifactId: string,
  publicationId: string
): void {
  running.set(installId, { artifactId, publicationId })
}

export function forgetRunningWindow(installId: string): void {
  running.delete(installId)
}

export function forgetAllRunningWindows(): void {
  running.clear()
}

/** The publications of `artifactId` an open window still runs. */
export function leasedPublications(artifactId: string): Set<string> {
  const ids = new Set<string>()
  for (const entry of running.values()) {
    if (entry.artifactId === artifactId) ids.add(entry.publicationId)
  }
  return ids
}

/** Whether the Install has an open window. */
export function isRunning(installId: string): boolean {
  return running.has(installId)
}
