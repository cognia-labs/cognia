/**
 * @jest-environment jsdom
 */
const deleteSecret = jest.fn(async (_ref: string) => undefined)
const storeFor = jest.fn((_accountId?: string) => ({ delete: deleteSecret }))
jest.mock("./credentials", () => ({
  ...jest.requireActual("./credentials"),
  createMcpCredentialStore: (accountId?: string) => storeFor(accountId),
}))
const call = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/tauri", () => ({
  transport: { call: (...args: unknown[]) => call(...args) },
}))
let onDesktop = true
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => onDesktop,
}))

import {
  eraseMcpStoredCredentials,
  hasMcpStoredCredentials,
  listMcpStoredCredentials,
  mergeMcpStoredCredentials,
  withoutMcpStoredCredentials,
} from "./stored-credentials"

const remote = (id: string, config: Record<string, unknown>) =>
  ({ id, name: `${id}-name`, transport: "http", config }) as never

beforeEach(() => {
  onDesktop = true
  deleteSecret.mockReset().mockResolvedValue(undefined)
  storeFor.mockClear()
  call.mockReset().mockResolvedValue(undefined)
})

describe("listMcpStoredCredentials", () => {
  it("names a server's own secrets and every key its OAuth tokens may sit under", async () => {
    const credentials = await listMcpStoredCredentials([
      remote("a", {
        url: "https://mcp.example/a",
        headers: {
          Authorization: { secretRef: "mcp/a/headers/Authorization" },
          Borrowed: { secretRef: "mcp/other/headers/Token" },
        },
      }),
    ])
    expect(credentials.secretRefs).toEqual(["mcp/a/headers/Authorization"])
    expect(credentials.oauthKeys).toEqual([
      expect.stringMatching(/^a:[0-9a-f]{32}:[0-9a-f]{16}$/),
      "a",
      "a-name",
    ])
  })

  it("still names the plain keys when the endpoint cannot carry OAuth", async () => {
    const credentials = await listMcpStoredCredentials([
      remote("a", { url: "http://lan.example/a" }),
    ])
    expect(credentials.oauthKeys).toEqual(["a", "a-name"])
  })

  it("has no OAuth keys off the desktop, for stdio, or for a row without a config", async () => {
    const stdio = { id: "s", name: "s", transport: "stdio", config: { command: "npx" } } as never
    expect(await listMcpStoredCredentials([stdio, { id: "broken" } as never])).toEqual({
      secretRefs: [],
      oauthKeys: [],
    })
    onDesktop = false
    expect(
      (await listMcpStoredCredentials([remote("a", { url: "https://mcp.example/a" })])).oauthKeys
    ).toEqual([])
  })
})

describe("eraseMcpStoredCredentials", () => {
  it("erases by name for the given account and returns only what stayed", async () => {
    deleteSecret.mockImplementation(async (ref) => {
      if (ref === "locked") throw new Error("keyring locked")
    })
    call.mockImplementation(async (_command, args) => {
      if ((args as { serverName: string }).serverName === "stuck") throw new Error("busy")
    })
    const left = await eraseMcpStoredCredentials(
      { secretRefs: ["free", "locked"], oauthKeys: ["stuck", "gone"] },
      "account-a"
    )
    expect(storeFor).toHaveBeenCalledWith("account-a")
    expect(call).toHaveBeenCalledWith("mcp_oauth_clear", { serverName: "gone" })
    expect(left).toEqual({ secretRefs: ["locked"], oauthKeys: ["stuck"] })
  })
})

it("merges, subtracts and tests names", () => {
  const a = { secretRefs: ["1", "2"], oauthKeys: ["k"] }
  const b = { secretRefs: ["2", "3"], oauthKeys: [] }
  expect(mergeMcpStoredCredentials(a, b)).toEqual({ secretRefs: ["1", "2", "3"], oauthKeys: ["k"] })
  expect(withoutMcpStoredCredentials(a, b)).toEqual({ secretRefs: ["1"], oauthKeys: ["k"] })
  expect(hasMcpStoredCredentials(b)).toBe(true)
  expect(hasMcpStoredCredentials({ secretRefs: [], oauthKeys: [] })).toBe(false)
})
