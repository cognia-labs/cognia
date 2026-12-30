import { isUnverifiedGithubAccount } from "./github-account"

it("counts a token account as unverified until it has a connection", () => {
  expect(isUnverifiedGithubAccount({ providerId: "github-pat" })).toBe(true)
  expect(isUnverifiedGithubAccount({ providerId: "github-pat", connectionId: "conn_1" })).toBe(
    false
  )
})

it("leaves other providers alone", () => {
  expect(isUnverifiedGithubAccount({ providerId: "github-app" })).toBe(false)
})
