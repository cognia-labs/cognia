import { githubAppClientId, githubAppIdOf, isUnverifiedGithubAccount } from "./github-account"

it.each(["github-pat", "github-app"])("counts a %s account until it has a connection", (id) => {
  expect(isUnverifiedGithubAccount({ providerId: id })).toBe(true)
  expect(isUnverifiedGithubAccount({ providerId: id, connectionId: "conn_1" })).toBe(false)
})

it("leaves other providers alone", () => {
  expect(isUnverifiedGithubAccount({ providerId: "lark-user" })).toBe(false)
})

it("reads the App back from the identity its connections are kept under", () => {
  expect(githubAppIdOf({ clientId: githubAppClientId(7) })).toBe(7)
  expect(() => githubAppIdOf({ clientId: "github-pat" })).toThrow("not a GitHub App")
})
