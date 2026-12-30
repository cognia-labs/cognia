/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"
import { toast } from "sonner"
import { listAuthConnections } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  groupIntegrationAccounts,
  type IntegrationAccountGroup,
} from "@/lib/integrations/account-groups"
import { connectGithubToken } from "@/lib/integrations/github-connection"
import {
  accountRow,
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
} from "@/lib/integrations/github-test-support"
import { useAccountActions } from "./use-account-actions"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
const mockFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (...args: unknown[]) => mockFetch(...args),
}))

const own = fineGrained("own")
const team = fineGrained("team")
let github: ReturnType<typeof scriptedGithub>
let host: ReturnType<typeof installGithubHost>
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  jest.clearAllMocks()
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({ [own]: githubUser(42, "octo"), [team]: githubUser(42, "octo") })
  mockFetch.mockImplementation(github.fetch)
  const { connectionRef } = await connectGithubToken({ token: own })
  await connectGithubToken({
    token: team,
    connectionRef,
    reach: { kind: "owner", owner: "acme" },
  })
  github.requests.length = 0
})
afterEach(() => host.dispose())

async function person(): Promise<IntegrationAccountGroup> {
  const [group] = groupIntegrationAccounts(
    await getDb().integrationAccounts.toArray(),
    await listAuthConnections()
  )
  return group
}
const keys = async () =>
  (await person()).connection!.keys.map(({ reach, status }) => `${reach.kind} ${status}`)

it("asks GitHub about each token one after the other, and marks them meanwhile", async () => {
  const group = await person()
  let running = 0
  let most = 0
  mockFetch.mockImplementation(async (...args: Parameters<typeof github.fetch>) => {
    most = Math.max(most, ++running)
    await new Promise((done) => setTimeout(done, 5))
    running -= 1
    return github.fetch(...args)
  })
  const { result } = renderHook(() => useAccountActions(group))
  let done: Promise<void> | undefined
  act(() => void (done = result.current.check()))
  expect(result.current.asking).toEqual(new Set(group.connection!.keys.map(({ id }) => id)))
  await act(async () => done)
  expect(result.current.asking.size).toBe(0)
  expect(github.requests.map(({ token }) => token)).toEqual([own, team])
  expect(most).toBe(1)
  expect(toast.success).toHaveBeenCalledWith("All 2 tokens work")
})

it("retires a token GitHub refuses, and does not send it again with the others", async () => {
  github.users[team] = { status: 401 }
  const { result, rerender } = renderHook(({ group }) => useAccountActions(group), {
    initialProps: { group: await person() },
  })
  await act(() => result.current.check())
  expect(toast.error).toHaveBeenCalledWith("GitHub refused this token. Cognia stopped using it.")
  expect(await keys()).toEqual(["self valid", "owner rejected"])

  rerender({ group: await person() })
  github.requests.length = 0
  await act(() => result.current.check())
  expect(github.requests.map(({ token }) => token)).toEqual([own])
  expect(result.current.canCheck).toBe(true)
})

it.each([
  [{ offline: true }, /could not be reached/],
  [{ status: 429, headers: { "retry-after": "60" } }, /asked to wait until/],
  [{ status: 500 }, /no clear answer/],
] as const)(
  "keeps the tokens when GitHub does not answer the question: %j",
  async (answer, text) => {
    github.users[own] = answer
    const group = await person()
    const { result } = renderHook(() => useAccountActions(group))
    await act(() => result.current.check())
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(text))
    expect(await keys()).toEqual(["self valid", "owner valid"])
  }
)

it("removes one token from this device and leaves the other", async () => {
  const group = await person()
  const { result } = renderHook(() => useAccountActions(group))
  const teamKey = group.connection!.keys[1].id
  await act(async () => void (await result.current.removeToken(teamKey)))
  expect(await keys()).toEqual(["self valid"])
  expect(host.everySecret()).not.toContain(team)
  expect(host.everySecret()).toContain(own)
  expect(github.requests).toEqual([])
})

it("notes whose token it is, and pauses every account of the person", async () => {
  await getDb().integrationAccounts.add(
    accountRow("alias", { connectionId: (await person()).connection!.id, remoteAccountId: "x" })
  )
  const group = await person()
  expect(group.rows).toHaveLength(2)
  const { result } = renderHook(() => useAccountActions(group))
  await act(
    async () =>
      void (await result.current.stateTokenOwner(group.connection!.keys[1].id, {
        kind: "owner",
        owner: "other",
      }))
  )
  expect((await person()).connection!.keys[1].reach).toEqual({ kind: "owner", owner: "other" })
  await act(() => result.current.setEnabled(false))
  expect((await person()).rows.map(({ enabled }) => enabled)).toEqual([false, false])
})

describe("a GitHub App", () => {
  let app: ReturnType<typeof scriptedGithubApp>
  beforeEach(async () => {
    await getDb().integrationAccounts.clear()
    app = scriptedGithubApp({
      42: { owner: "acme", permissions: { contents: "write", issues: "write" } },
    })
    mockFetch.mockImplementation(app.fetch)
    await connectScriptedApp(app)
    app.appRequests.length = 0
  })
  const check = async () => {
    const { result } = renderHook(({ group }) => useAccountActions(group), {
      initialProps: { group: await person() },
    })
    await act(() => result.current.check())
  }

  it("has its installation asked about, and says that it works", async () => {
    await check()
    expect(app.appRequests).toHaveLength(1)
    expect(toast.success).toHaveBeenCalledWith("The account works")
  })

  it("leaves it to the page to say what the installation lacks", async () => {
    app.installations[42].permissions = {}
    await check()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect((await person()).account.health).toBe("degraded")
  })

  it("retires a refused key, which a person may still have checked again", async () => {
    app.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
    await check()
    expect(toast.error).toHaveBeenCalledWith(
      "GitHub refused this private key. Cognia stopped using it."
    )
    const group = await person()
    const { result } = renderHook(() => useAccountActions(group))
    expect(result.current.canCheck).toBe(false)
    app.asApp = () => undefined
    await act(() => result.current.checkToken(group.connection!.keys[0].id))
    expect((await person()).connection!.keys[0].status).toBe("valid")
  })

  it("says when the clock of this device is the problem", async () => {
    app.asApp = () => ({
      status: 401,
      body: { message: "'Issued at' claim ('iat') must be an Integer representing the past" },
    })
    await check()
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/clock of this device/))
    expect((await person()).connection!.keys[0].status).toBe("valid")
  })
})
