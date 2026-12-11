import { createScmHost, type ScmHost } from "@/lib/scm/host"
import type { ChangesetAcceptancePort } from "@/types/modules/ports/changeset-acceptance"

export function createChangesetAcceptancePort(
  host: Pick<ScmHost, "getChangeset"> = createScmHost(),
  resolveRepo: (repoPath: string) => Promise<{ fullName: string } | null> = async (repoPath) => {
    const { createResolveTeamRepo } = await import("@/lib/github/repository-access")
    return createResolveTeamRepo()(repoPath)
  }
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
    async matchesMergedReceipt({ changesetId, rootId, receiptId, expectedHeadSha }) {
      const changeset = await host.getChangeset(changesetId)
      if (!changeset || changeset.ownerRef !== rootId) return false
      if (changeset.state !== "merged") return false
      const merge = changeset.pullRequest?.merge
      if (!merge || merge.receiptId !== receiptId) return false
      if (expectedHeadSha !== undefined) {
        if (changeset.headSha !== expectedHeadSha) return false
        if (changeset.pullRequest?.headSha !== expectedHeadSha) return false
        if (merge.headSha !== expectedHeadSha) return false
      }
      return true
    },
    async resolveRepositoryFullName(repoPath) {
      const resolved = await resolveRepo(repoPath).catch(() => null)
      return resolved?.fullName ?? null
    },
  }
}

export const port: ChangesetAcceptancePort = createChangesetAcceptancePort()
