/**
 * One GraphQL call to a repository's own GitHub deployment.
 *
 * Octokit's base URL is the REST root, and on github.com GraphQL is below it.
 * On GitHub Enterprise Server the REST root is `https://<host>/api/v3` and
 * GraphQL is next to it, at `https://<host>/api/graphql`, so there the address
 * is spelled out.
 *
 * GraphQL answers 200 with an `errors` list when it refuses. That is an error
 * here: a payload with holes in it must not read as "there are none".
 */

import { isGithubDotCom, type GithubHost } from "./host"
import type { OctokitLike } from "./pr-observe/types"

interface GraphqlProblem {
  type?: string
  message?: string
  extensions?: { code?: string }
}

export class GithubGraphqlError extends Error {
  constructor(readonly problems: readonly GraphqlProblem[]) {
    super(problems.map((problem) => problem.message ?? problem.type ?? "unknown").join("; "))
    this.name = "GithubGraphqlError"
  }

  /** The credentials may not read or do this. */
  get forbidden(): boolean {
    return (
      this.problems.length > 0 &&
      this.problems.every(({ type }) => type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES")
    )
  }

  /** The deployment's schema has no such field or type: it is an older version. */
  get unknownToServer(): boolean {
    return (
      this.problems.length > 0 &&
      this.problems.every((problem) =>
        /^(undefinedField|undefinedType|argumentNotAccepted)$/.test(problem.extensions?.code ?? "")
      )
    )
  }
}

function endpoint(host: GithubHost): string {
  return isGithubDotCom(host) ? "/graphql" : `${host.apiBaseUrl.replace(/\/v3$/, "")}/graphql`
}

async function call<T>(
  octokit: Pick<OctokitLike, "request">,
  host: GithubHost,
  body: Record<string, unknown>
): Promise<T> {
  const { data } = (await octokit.request(`POST ${endpoint(host)}`, body)) as {
    data: { data?: T | null; errors?: GraphqlProblem[] } | undefined
  }
  if (data?.errors?.length) throw new GithubGraphqlError(data.errors)
  if (!data?.data) throw new GithubGraphqlError([{ message: "GitHub answered without data" }])
  return data.data
}

export function githubQuery<T>(
  octokit: Pick<OctokitLike, "request">,
  host: GithubHost,
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  return call(octokit, host, { query, variables })
}

/** Sent once: the client repeats what failed on GitHub's side, and a reply would be there twice. */
export async function githubMutation(
  octokit: Pick<OctokitLike, "request">,
  host: GithubHost,
  query: string,
  variables: Record<string, unknown>
): Promise<void> {
  await call(octokit, host, { query, variables, request: { retries: 0 } })
}
