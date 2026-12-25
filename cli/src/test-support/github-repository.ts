/** The commit every ref of a {@link githubRepository} resolves to. */
export const GITHUB_COMMIT = "0123456789abcdef0123456789abcdef01234567"
export const GITHUB_RAW = "https://raw.githubusercontent.com/"

export type GithubFiles = Record<string, string | Uint8Array>

/**
 * A `fetch` that serves `files` (by repo path) as a public GitHub repository:
 * the commit and tree APIs, and the raw host the files are read from. `answer`
 * replies first where it returns a response.
 */
export function githubRepository(
  files: GithubFiles,
  answer: (url: string) => Response | undefined = () => undefined
): (input: string) => Promise<Response> {
  return async (input) => {
    const url = String(input)
    const answered = answer(url)
    if (answered) return answered
    if (url.includes("/commits/")) return Response.json({ sha: GITHUB_COMMIT })
    if (url.includes("/git/trees/")) {
      const tree = Object.keys(files).map((path) => ({ path, type: "blob", mode: "100644" }))
      return Response.json({ tree, truncated: false })
    }
    // `<owner>/<repo>/<ref>/<path>`
    const path = decodeURIComponent(url.slice(GITHUB_RAW.length).split("/").slice(3).join("/"))
    const file = url.startsWith(GITHUB_RAW) ? files[path] : undefined
    return file === undefined ? new Response(null, { status: 404 }) : new Response(file as BodyInit)
  }
}
