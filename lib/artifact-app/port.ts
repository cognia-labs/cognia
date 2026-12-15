/**
 * The `artifact-installs` port (ADR-0261 §7): the installed set the artifact
 * store's guards read, and the actions deletion paths and the artifact module
 * need. Loading this file starts following the account database.
 */
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import type {
  ArtifactInstallsPort,
  ArtifactInstallsQuery,
  InstalledArtifactRef,
} from "@/types/modules/ports/artifact-installs"
import type { ArtifactAppInstall } from "@/types/artifact-app/install"
import { readPublication } from "@/lib/artifacts/publications"
import { currentArtifactAppsUnavailableReason } from "./flag"
import {
  currentInstallForArtifact,
  getInstallForArtifact,
  inStandaloneTarget,
  installedArtifactIds,
  listInstalls,
  startInstallTracking,
  subscribeInstalls,
} from "./installs"
import { hostArtifactAppNative } from "./native"
import { publishToApp, uninstallApp } from "./operations"
import { askAgentDeletion, requestPublishDialog } from "./requests"

/** Whether a deletion matching `query` would remove `install`'s source. */
export function installMatches(install: ArtifactAppInstall, query: ArtifactInstallsQuery): boolean {
  // The source's live placement wins: a conversation or project can change
  // after install (a workspace removed in "detach" mode moves its artifacts).
  const source = useArtifactStore.getState().artifacts[install.artifactId]
  const sessionId = source?.sessionId ?? install.sessionId
  const projectId = source ? source.projectId : install.projectId
  if (query.artifactIds?.includes(install.artifactId)) return true
  if (query.sessionIds?.includes(sessionId)) return true
  if (query.projectId !== undefined && projectId === query.projectId) return true
  return false
}

function refOf(install: ArtifactAppInstall): InstalledArtifactRef {
  return {
    installId: install.installId,
    artifactId: install.artifactId,
    displayName: install.displayName,
    sessionId: install.sessionId,
    projectId: install.projectId,
  }
}

export const port: ArtifactInstallsPort = {
  protectedArtifactIds: () => installedArtifactIds(),
  subscribe: subscribeInstalls,
  async findInstalls(query) {
    if (query.projectId !== undefined && query.sessionIds) {
      const { workspaceAppInstalls } = await import("@/lib/db/project-scope")
      return (await workspaceAppInstalls(query.projectId, query.sessionIds)).map(refOf)
    }
    return (await listInstalls()).filter((install) => installMatches(install, query)).map(refOf)
  },
  async uninstallForDeletion(installIds) {
    const native = hostArtifactAppNative()
    for (const installId of installIds) await uninstallApp(installId, { native })
  },
  async confirmAgentDeletion(artifactId) {
    const install = await getInstallForArtifact(artifactId)
    // Not installed (any more): nothing stands in the agent's way.
    if (!install) return "uninstalled"
    const answer = await askAgentDeletion(artifactId, install.displayName)
    if (answer === "keep") return "kept"
    await uninstallApp(install.installId, { native: hostArtifactAppNative() })
    return "uninstalled"
  },
  requestPublish: requestPublishDialog,
  canPublish(artifactId) {
    const install = currentInstallForArtifact(artifactId)
    return (
      (install?.state === "installed" || install?.state === "disabled") &&
      currentArtifactAppsUnavailableReason() === null &&
      inStandaloneTarget()
    )
  },
  async publishReviewed(artifactId, fromVersion, toVersion) {
    const install = await getInstallForArtifact(artifactId)
    const running = install ? await readPublication(install.publicationId) : undefined
    if (running?.sourceVersion === fromVersion) {
      try {
        await publishToApp({ artifactId, expectedSourceVersion: toVersion }, {})
        return "published"
      } catch {
        // The dialog shows what changed and says why it cannot ship.
      }
    }
    requestPublishDialog(artifactId)
    return "dialog"
  },
}

startInstallTracking()
