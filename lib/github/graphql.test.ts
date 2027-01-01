import { GITHUB_DOT_COM, parseGithubHost } from "./host"
import { GithubGraphqlError, githubMutation, githubQuery } from "./graphql"

const answering = (data: unknown) => ({
  request: jest.fn(async () => ({ status: 200, headers: {}, data })),
})

it("asks GraphQL where each deployment serves it", async () => {
  const octokit = answering({ data: { viewer: { login: "ann" } } })
  await expect(githubQuery(octokit, GITHUB_DOT_COM, "query { viewer }", { a: 1 })).resolves.toEqual(
    { viewer: { login: "ann" } }
  )
  await githubQuery(octokit, parseGithubHost("https://ghe.acme.com")!, "q", {})
  expect(octokit.request.mock.calls).toEqual([
    ["POST /graphql", { query: "query { viewer }", variables: { a: 1 } }],
    ["POST https://ghe.acme.com/api/graphql", { query: "q", variables: {} }],
  ])
})

it("is an error when GitHub answers with problems, even with part of the data", async () => {
  const failure: GithubGraphqlError = await githubQuery<never>(
    answering({
      data: { repository: null },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
    }),
    GITHUB_DOT_COM,
    "q",
    {}
  ).catch((error) => error)
  expect(failure).toBeInstanceOf(GithubGraphqlError)
  expect(failure.message).toBe("Could not resolve to a Repository")
  expect(failure.forbidden).toBe(false)
  expect(failure.unknownToServer).toBe(false)
  await expect(githubQuery(answering(undefined), GITHUB_DOT_COM, "q", {})).rejects.toThrow(
    "without data"
  )
})

it("tells a missing permission from a schema that does not know the field", () => {
  expect(new GithubGraphqlError([{ type: "FORBIDDEN" }]).forbidden).toBe(true)
  const old = { extensions: { code: "undefinedField" } }
  expect(new GithubGraphqlError([old]).unknownToServer).toBe(true)
  // One that is about something else decides.
  expect(new GithubGraphqlError([old, { type: "NOT_FOUND" }]).unknownToServer).toBe(false)
  expect(new GithubGraphqlError([]).forbidden).toBe(false)
})

it("does not repeat a change", async () => {
  const octokit = answering({ data: {} })
  await githubMutation(octokit, GITHUB_DOT_COM, "mutation", { id: "T" })
  expect(octokit.request).toHaveBeenCalledWith("POST /graphql", {
    query: "mutation",
    variables: { id: "T" },
    request: { retries: 0 },
  })
})
