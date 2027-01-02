import type { Page } from "@playwright/test"
import {
  getActiveAccountId,
  listAccountsForProvider,
  prepareSubscriptionFixture,
  readOpenUrlCalls,
  setActiveAccountId,
} from "./subscription"

jest.mock("./db-reset", () => ({ waitForTestGlobals: jest.fn() }))
jest.mock("@playwright/test", () => ({
  expect: {
    poll: (read: () => Promise<unknown>) => ({
      not: { toBeNull: async () => expect(await read()).not.toBeNull() },
    }),
  },
}))

function nativeVault() {
  const runtime = { accountId: "acct_desktop_local_workspace", targetId: "local-host" }
  const accounts: Array<{ id: string; email: string; createdAtMs: number }> = []
  const presets: Array<{ id: string; label: string }> = []
  const call = jest.fn(async (command: string, args: Record<string, unknown>) => {
    if (command === "subscription_list_accounts") return [...accounts]
    if (command === "subscription_list_presets") return [...presets]
    if (command === "subscription_get_active")
      return { activeAccountId: "active", env: { ANTHROPIC_API_KEY: "secret" } }
    if (command === "subscription_delete_account") {
      const index = accounts.findIndex(({ id }) => id === args.accountId)
      if (index >= 0) accounts.splice(index, 1)
      return
    }
    if (command === "subscription_delete_preset") {
      const index = presets.findIndex(({ id }) => id === args.presetId)
      if (index >= 0) presets.splice(index, 1)
      return
    }
    throw new Error(`Unexpected IPC ${command}`)
  })
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __cogniaE2ECompanion: { runtime: async () => runtime, call },
      __cogniaE2EOpenUrlCalls: [
        "https://claude.ai/oauth/authorize?code_challenge_method=S256&state=secret&code_challenge=secret",
      ],
    },
  })
  const page = {
    evaluate: (fn: (value: unknown) => unknown, arg: unknown) => fn(arg),
  } as unknown as Page
  return { page, runtime, call, accounts, presets }
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window")
})

it("returns just the active id and scopes commands to the local desktop owner", async () => {
  const { page, call } = nativeVault()
  expect(await getActiveAccountId(page, "anthropic")).toBe("active")
  expect(call).toHaveBeenCalledWith("subscription_get_active", {
    provider: "anthropic",
    localAccountId: "acct_desktop_local_workspace",
  })
})

it("keeps nonfixture email and OAuth parameters on the renderer side of the trace", async () => {
  const { page, accounts } = nativeVault()
  accounts.push({ id: "existing", email: "private@example.com", createdAtMs: 0 })
  const identity = await listAccountsForProvider(page, "anthropic")
  expect(JSON.stringify(identity)).not.toContain("private@example.com")
  expect(await readOpenUrlCalls(page)).toEqual([
    {
      origin: "https://claude.ai",
      pathname: "/oauth/authorize",
      challengeMethod: "S256",
      hasChallenge: true,
      hasState: true,
    },
  ])
})

it.each([{ targetId: "paired-host" }, { accountId: "other-account" }])(
  "blocks writes after switching to %o",
  async (changed) => {
    const { page, call, runtime } = nativeVault()
    Object.assign(runtime, changed)
    await expect(setActiveAccountId(page, "anthropic", null)).rejects.toThrow("local desktop")
    expect(call).not.toHaveBeenCalled()
  }
)

it("refuses pre-existing records without deleting or replacing them", async () => {
  const { page, call, presets } = nativeVault()
  presets.push({ id: "existing", label: "E2E Bedrock" })
  await expect(prepareSubscriptionFixture(page, "anthropic")).rejects.toThrow("left untouched")
  expect(call.mock.calls.map(([method]) => method)).toEqual([
    "subscription_list_accounts",
    "subscription_list_presets",
  ])
})

it("removes only this test's known records, without a remote logout", async () => {
  const { page, call, accounts, presets } = nativeVault()
  const cleanup = await prepareSubscriptionFixture(page, "anthropic")
  accounts.push(
    { id: "fixture", email: "e2e-first@example.com", createdAtMs: Date.now() },
    { id: "other", email: "unknown@example.com", createdAtMs: Date.now() },
    { id: "old", email: "e2e-first@example.com", createdAtMs: 1 }
  )
  presets.push({ id: "fixture", label: "E2E Bedrock" }, { id: "other", label: "Another preset" })
  await expect(cleanup()).rejects.toThrow("left untouched")
  expect(accounts.map(({ id }) => id)).toEqual(["other", "old"])
  expect(presets.map(({ id }) => id)).toEqual(["other"])
  expect(call).toHaveBeenCalledWith(
    "subscription_delete_account",
    expect.objectContaining({
      accountId: "fixture",
      signOutRemotely: false,
    })
  )
})
