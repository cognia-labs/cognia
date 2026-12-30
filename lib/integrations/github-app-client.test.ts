/** @jest-environment node */
import { GITHUB_DOT_COM, parseGithubHost } from "@/lib/github/host"
import {
  __resetGithubAppClockForTesting,
  askGithubAsApp,
  GithubAppError,
  listGithubInstallations,
  readGithubInstallation,
  type GithubApp,
} from "./github-app-client"
import { appKey, scriptedGithubApp, type ScriptedAnswer } from "./github-test-support"

const NOW = Date.parse("2026-12-30T12:00:00Z")
const app: GithubApp = { appId: 7, host: GITHUB_DOT_COM, privateKey: appKey() }
const now = () => NOW
beforeEach(__resetGithubAppClockForTesting)

const github = (answer?: ScriptedAnswer) => {
  const scripted = scriptedGithubApp({
    42: { owner: "acme", permissions: { issues: "write" } },
    43: { owner: "beta", suspended: true },
  })
  if (answer) scripted.asApp = () => answer
  return scripted
}
const problemOf = (answer: ScriptedAnswer) =>
  readGithubInstallation(app, "42", { fetch: github(answer).fetch, now }).catch(
    (error: unknown) => error as GithubAppError
  ) as Promise<GithubAppError>

it("reads what an installation is", async () => {
  const { fetch, appRequests } = github()
  await expect(readGithubInstallation(app, "42", { fetch, now })).resolves.toEqual({
    id: "42",
    owner: "acme",
    permissions: { issues: "write", metadata: "read" },
    suspended: false,
  })
  expect(appRequests).toEqual([
    expect.objectContaining({ url: "https://api.github.com/app/installations/42", method: "GET" }),
  ])
  await expect(readGithubInstallation(app, "43", { fetch, now })).resolves.toMatchObject({
    suspended: true,
  })
})

it("asks the App's own server", async () => {
  const { fetch, appRequests } = github()
  const host = parseGithubHost("https://ghe.example.com")!
  await readGithubInstallation({ ...app, host }, "42", { fetch, now })
  expect(appRequests[0].url).toBe("https://ghe.example.com/api/v3/app/installations/42")
})

it("lists every page of installations", async () => {
  const scripted = github()
  scripted.asApp = ({ url }) => {
    const page = Number(new URL(url).searchParams.get("page"))
    const many = Array.from({ length: page === 1 ? 100 : 1 }, (_, index) => ({
      id: page * 1000 + index,
      // An enterprise has no login.
      account: page === 2 ? { slug: "big-corp" } : { login: `org-${index}`, avatar_url: "a.png" },
    }))
    return { body: many }
  }
  const found = await listGithubInstallations(app, { fetch: scripted.fetch, now })
  expect(found).toHaveLength(101)
  expect(found[0]).toMatchObject({ id: "1000", owner: "org-0", avatarUrl: "a.png" })
  expect(found[100]).toMatchObject({ id: "2000", owner: "big-corp", permissions: {} })
})

it.each<[string, ScriptedAnswer]>([
  ["refused", { status: 401, body: { message: "A JSON web token could not be decoded" } }],
  ["not-installed", { status: 404 }],
  ["suspended", { status: 403, body: { message: "This installation has been suspended" } }],
  ["blocked", { status: 403, body: { message: "Although you appear to have…" } }],
  ["unexpected", { status: 500 }],
  ["unexpected", { body: { id: "42" } }],
  ["offline", { offline: true }],
])("says %s for what GitHub answers", async (problem, answer) => {
  expect(await problemOf(answer)).toMatchObject({ name: "GithubAppError", problem })
})

it("says until when GitHub wants to be left alone", async () => {
  const limited = { status: 403, headers: { "retry-after": "60", "x-github-request-id": "R1" } }
  expect(await problemOf(limited)).toMatchObject({
    problem: "paused",
    until: NOW + 60_000,
    status: 403,
    requestId: "R1",
    retryAfter: "60",
  })
})

it("asks GitHub nothing with something that is no key", async () => {
  const { fetch, appRequests } = github()
  await expect(
    readGithubInstallation({ ...app, privateKey: "KEY" }, "42", { fetch, now })
  ).rejects.toMatchObject({ problem: "malformed" })
  expect(appRequests).toEqual([])
})

it("never lets the signed token into an error", async () => {
  const fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    throw new Error(`failed: ${JSON.stringify(init.headers)}`)
  }
  const failure = (await askGithubAsApp(app, "/app", {}, { fetch, now }).catch(
    (error: unknown) => error
  )) as GithubAppError
  expect(failure.problem).toBe("offline")
  expect(JSON.stringify([failure.message, failure.cause])).not.toMatch(/Bearer|eyJ/)
})

describe("with a clock GitHub does not agree with", () => {
  const claims = (token: string | undefined) =>
    JSON.parse(Buffer.from(token!.split(".")[1], "base64url").toString()) as { exp: number }
  const complaint: ScriptedAnswer = {
    status: 401,
    body: { message: "'Expiration time' claim ('exp') is too far in the future" },
  }

  it("signs with GitHub's own time from then on", async () => {
    const scripted = github()
    const theirs = NOW - 3_600_000
    scripted.asApp = ({ token }) =>
      claims(token).exp * 1000 > theirs + 600_000
        ? { ...complaint, headers: { date: new Date(theirs).toUTCString() } }
        : undefined
    const deps = { fetch: scripted.fetch, now }
    await expect(readGithubInstallation(app, "42", deps)).resolves.toMatchObject({ owner: "acme" })
    expect(scripted.appRequests).toHaveLength(2)
    await readGithubInstallation(app, "42", deps)
    expect(scripted.appRequests).toHaveLength(3)
  })

  it("does not blame the key when GitHub does not say what time it is", async () => {
    expect(await problemOf(complaint)).toMatchObject({ problem: "clock" })
  })

  it("does not sign in again and again while the clock is as it was", async () => {
    const scripted = github(complaint)
    let time = NOW
    const ask = () => readGithubInstallation(app, "42", { fetch: scripted.fetch, now: () => time })
    for (let count = 0; count < 5; count += 1)
      await expect(ask()).rejects.toMatchObject({ problem: "clock" })
    expect(scripted.appRequests).toHaveLength(1)
    // Somebody set the clock.
    time = NOW - 3_600_000
    scripted.asApp = () => undefined
    await expect(ask()).resolves.toMatchObject({ owner: "acme" })
  })
})
