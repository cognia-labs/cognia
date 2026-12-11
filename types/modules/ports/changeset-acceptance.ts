// The `changeset-acceptance` capability port (ADR-0264 §6; ADR-0250 §14):
// verifies that a delivery acceptance decision bound to a changeset still
// matches that changeset's current head (and published PR head, when any)
// under the same execution root. The `scm` module provides it
// (`lib/scm/ports/changeset-acceptance.ts`), so the kernel's plugin issues API
// (`lib/plugin/api/issues-api.ts`) never imports `lib/scm/`.

export interface ChangesetAcceptancePort {
  /**
   * True only when `changesetId` exists on the Host, belongs to `rootId`,
   * still sits at `expectedRevision`, and (if published) its pull request also
   * sits at `expectedRevision`.
   */
  matchesRevision(input: {
    changesetId: string
    rootId: string
    expectedRevision: string
  }): Promise<boolean>
  /**
   * True only when `changesetId` belongs to `rootId`, is actually `merged`,
   * its pull request carries `merge.receiptId === receiptId`, and (when given)
   * its head and PR head match `expectedHeadSha`.
   */
  matchesMergedReceipt?(input: {
    changesetId: string
    rootId: string
    receiptId: string
    expectedHeadSha?: string
  }): Promise<boolean>
  /**
   * Resolve the `owner/repo` full name for a local Git checkout path so
   * kernel execution-root selection can match a Project's `github-repo`
   * binding without importing `lib/github/` or `lib/git/`.
   */
  resolveRepositoryFullName?(repoPath: string): Promise<string | null>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "changeset-acceptance": ChangesetAcceptancePort
  }
}
