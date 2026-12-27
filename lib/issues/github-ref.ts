/**
 * The GitHub issue a local issue stands for, however it was linked.
 *
 * `externalRefs` is the record: an import, a publish and a manual link all
 * write one. `Issue.githubRef` is its denormalised copy and only the manual
 * link writes it, so reading that field misses every imported issue. Pure:
 * the board, the run adapter and the IM card all resolve through here.
 */

import type { Issue, IssueGithubRef } from "@cognia/plugin-contract/types/issues/index"

/** An `owner/repo#12` external id. */
function parseExternalId(externalId: string): { repoFullName: string; number: number } | null {
  const match = /^([^/#\s]+\/[^/#\s]+)#([1-9]\d*)$/.exec(externalId)
  return match ? { repoFullName: match[1], number: Number(match[2]) } : null
}

/** `undefined` without a link, or once the remote issue left the repository. */
export function githubRefOf(
  issue: Partial<Pick<Issue, "externalRefs" | "githubRef">>
): IssueGithubRef | undefined {
  const linked = (issue.externalRefs ?? []).filter((ref) => ref.provider === "github")
  if (linked.length === 0) return issue.githubRef
  const live = linked.flatMap((ref) => {
    const parsed = ref.departedAt === undefined ? parseExternalId(ref.externalId) : null
    return parsed
      ? [
          {
            ...parsed,
            htmlUrl: ref.url ?? `https://github.com/${parsed.repoFullName}/issues/${parsed.number}`,
          },
        ]
      : []
  })
  const chosen = issue.githubRef
  return (
    live.find(
      (ref) => ref.repoFullName === chosen?.repoFullName && ref.number === chosen?.number
    ) ?? live[0]
  )
}
