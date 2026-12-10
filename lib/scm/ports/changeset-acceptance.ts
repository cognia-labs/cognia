import { createScmHost, type ScmHost } from "@/lib/scm/host"
import type { ChangesetAcceptancePort } from "@/types/modules/ports/changeset-acceptance"

export function createChangesetAcceptancePort(
  host: Pick<ScmHost, "getChangeset"> = createScmHost()
): ChangesetAcceptancePort {
  return {
    async matchesRevision({ changesetId, rootId, expectedRevision }) {
      const changeset = await host.getChangeset(changesetId)
      if (!changeset || changeset.ownerRef !== rootId) return false
      if (changeset.headSha !== expectedRevision) return false
      if (changeset.pullRequest && changeset.pullRequest.headSha !== expectedRevision) {
        return false
      }
      return true
    },
  }
}

export const port: ChangesetAcceptancePort = createChangesetAcceptancePort()
