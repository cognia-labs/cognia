import { GithubPausedError, githubQuotaSpentUntil, githubRetryAt } from "./rate-limit"

const NOW = Date.UTC(2026, 11, 30, 8)
const seconds = (at: number) => String(at / 1000)

describe("githubRetryAt", () => {
  it.each<[string, Parameters<typeof githubRetryAt>[0], number | undefined]>([
    ["a named wait", { status: 429, headers: { "Retry-After": "30" } }, NOW + 30_000],
    [
      "a named date",
      { status: 403, headers: { "retry-after": new Date(NOW + 90_000).toUTCString() } },
      NOW + 90_000,
    ],
    [
      "a spent quota",
      {
        status: 403,
        headers: new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": seconds(NOW + 600_000),
        }),
      },
      NOW + 600_000,
    ],
    [
      "a secondary limit without a time",
      { status: 403, message: "You have exceeded a secondary rate limit." },
      NOW + 60_000,
    ],
    ["a bare 429", { status: 429 }, NOW + 60_000],
    [
      "too many bad logins",
      { status: 403, message: "Maximum number of login attempts exceeded." },
      NOW + 15 * 60_000,
    ],
    [
      "an absurd wait, up to a day",
      { status: 429, headers: { "retry-after": "999999" } },
      NOW + 24 * 60 * 60_000,
    ],
    [
      "one repository it may not touch",
      {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
        message: "Resource not accessible by personal access token",
      },
      undefined,
    ],
    ["a refused token", { status: 401, headers: { "retry-after": "5" } }, undefined],
    ["a success", { status: 200, headers: { "x-ratelimit-remaining": "0" } }, undefined],
  ])("reads %s", (_name, answer, expected) => {
    expect(githubRetryAt(answer, NOW)).toBe(expected)
  })
})

describe("githubQuotaSpentUntil", () => {
  const headers = (resource: string, remaining = "0") => ({
    "x-ratelimit-remaining": remaining,
    "x-ratelimit-resource": resource,
    "x-ratelimit-reset": seconds(NOW + 60_000),
  })
  it("stops after the last request of the shared quota, not after a search", () => {
    expect(githubQuotaSpentUntil(headers("core"), NOW)).toBe(NOW + 60_000)
    expect(githubQuotaSpentUntil(headers("graphql"), NOW)).toBe(NOW + 60_000)
    expect(githubQuotaSpentUntil(headers("search"), NOW)).toBeUndefined()
    expect(githubQuotaSpentUntil(headers("core", "1"), NOW)).toBeUndefined()
    expect(githubQuotaSpentUntil(undefined, NOW)).toBeUndefined()
  })
})

it("a pause says until when, and never a time that is over", () => {
  expect(new GithubPausedError(NOW + 5_000, NOW)).toMatchObject({
    until: NOW + 5_000,
    retryAfterMs: 5_000,
    message: expect.stringContaining(new Date(NOW + 5_000).toISOString()),
  })
  expect(new GithubPausedError(NOW - 1, NOW).retryAfterMs).toBe(0)
})
