/**
 * Pull-request review publication policy, shared by the `github-delivery`
 * plugin's review actions and the host's repository review UI
 * (`lib/review/github-provider.ts`): validates inline comments and the
 * verdict, re-checks the exact head SHA, refuses self-approval, and reconciles
 * a retried publication against this publisher's reviews already on the pull
 * request so a lost response cannot double-post. Transport and credentials
 * remain owned by the callers, which pass `request`.
 */
export type GithubReviewRequest = <T>(
  path: string,
  method?: string,
  body?: unknown
) => Promise<{ data: T }>

/** A publication's own mark in a body: nobody else's review can equal that body. */
const PUBLICATION_MARK = /<!-- cognia-[a-z0-9-]+:[^>]+ -->/

export async function publishGithubReview(
  input: Record<string, unknown> & { repoFullName: string; prNumber: number },
  request: GithubReviewRequest,
  options: { allowDraftComment?: boolean } = {}
): Promise<unknown> {
  const number = input.prNumber
  const comments = input.comments as
    Array<{ path: string; line: number; side: string; body: string }> | undefined
  if (
    comments !== undefined &&
    (!Array.isArray(comments) ||
      comments.length > 50 ||
      comments.some(
        (comment) =>
          !comment ||
          typeof comment.path !== "string" ||
          !comment.path ||
          comment.path.startsWith("/") ||
          comment.path.includes("\\") ||
          comment.path.split("/").includes("..") ||
          !Number.isSafeInteger(comment.line) ||
          comment.line < 1 ||
          !["LEFT", "RIGHT"].includes(comment.side) ||
          typeof comment.body !== "string" ||
          !comment.body.trim()
      ))
  )
    throw new Error("Invalid inline review comments")
  if (
    !(comments?.length && input.body === undefined) &&
    (typeof input.body !== "string" || !input.body.trim())
  )
    throw new Error("A review requires a body")
  const body = typeof input.body === "string" ? input.body : ""
  const event = input.event ?? "COMMENT"
  if (!["COMMENT", "REQUEST_CHANGES", "APPROVE"].includes(event as string))
    throw new Error("Invalid review event")
  if (event === "APPROVE" && comments?.length)
    throw new Error("Approval cannot include unresolved findings")
  if ((event !== "COMMENT" || comments?.length) && typeof input.commitId !== "string")
    throw new Error("A verdict or inline review requires an exact commitId")
  if (typeof input.commitId === "string") {
    const path = `/repos/${input.repoFullName}/pulls/${number}`
    const current = await request<{
      head: { sha: string }
      state: string
      draft?: boolean
      body?: string
      user?: { id: number }
    }>(path)
    if (
      current.data.state !== "open" ||
      (current.data.draft && !(options.allowDraftComment && event === "COMMENT")) ||
      current.data.head.sha !== input.commitId
    )
      throw new Error("Approved review target SHA changed or PR closed")
    // Resolved by the provider, never supplied by the caller. A credential that
    // cannot name its actor proves nothing about who wrote a review.
    let viewerId: number | undefined
    const viewer = async () => {
      viewerId ??= (await request<{ id?: number }>("/user")).data.id
      if (!viewerId) throw new Error("Cannot verify review actor identity")
      return viewerId
    }
    if (event === "APPROVE") {
      if (current.data.body?.includes("<!-- cognia-github-devin:"))
        throw new Error("Cannot approve a Bot-produced pull request")
      if (!current.data.user?.id) throw new Error("Cannot verify review actor identity")
      if ((await viewer()) === current.data.user.id)
        throw new Error("Cannot approve your own pull request")
    }
    // Search every page before retrying a POST. Two people may write the same
    // words about the same commit, so an unmarked match must also be the viewer's.
    for (let page = 1; ; page += 1) {
      const reviews = await request<
        Array<{
          id?: number
          body?: string
          commit_id?: string
          state?: string
          user?: { id: number } | null
        }>
      >(`${path}/reviews?per_page=100&page=${page}`)
      const same = reviews.data.filter(
        (review) =>
          review.body === body &&
          review.commit_id === input.commitId &&
          review.state ===
            (
              {
                COMMENT: "COMMENTED",
                REQUEST_CHANGES: "CHANGES_REQUESTED",
                APPROVE: "APPROVED",
              } as Record<string, string>
            )[event as string]
      )
      const own = same.length && !PUBLICATION_MARK.test(body) ? await viewer() : undefined
      const match = same.find((review) => own === undefined || review.user?.id === own)
      if (match) {
        if (comments?.length) {
          if (!match.id) throw new Error("Cannot verify existing inline review")
          const existingComments: typeof comments = []
          for (let commentPage = 1; ; commentPage++) {
            const page = await request<typeof comments>(
              `${path}/reviews/${match.id}/comments?per_page=100&page=${commentPage}`
            )
            existingComments.push(...page.data)
            if (page.data.length < 100) break
          }
          const canonical = (items: typeof comments) =>
            JSON.stringify(
              items
                .map((comment) => ({
                  path: comment.path,
                  line: comment.line,
                  side: comment.side,
                  body: comment.body,
                }))
                .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
            )
          if (canonical(existingComments) !== canonical(comments))
            throw new Error("Existing inline review content differs from approved content")
        }
        return match
      }
      if (reviews.data.length < 100) break
    }
  }
  return (
    await request(`/repos/${input.repoFullName}/pulls/${number}/reviews`, "POST", {
      event,
      body,
      ...(comments?.length ? { comments } : {}),
      ...(typeof input.commitId === "string" ? { commit_id: input.commitId } : {}),
    })
  ).data
}
