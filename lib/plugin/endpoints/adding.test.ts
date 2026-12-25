import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"

import type { EndpointGrant } from "./native"

const mockNative = {
  checkEndpointTarget: jest.fn(),
  declareEndpoints: jest.fn(async () => undefined),
  findEndpointCandidates: jest.fn(),
  grantEndpoint: jest.fn(),
  listEndpointGrants: jest.fn<Promise<EndpointGrant[]>, [string?]>(),
  removeEndpointGrant: jest.fn(async () => undefined),
}
jest.mock("./native", () => ({
  ...jest.requireActual("./native"),
  checkEndpointTarget: (...args: unknown[]) => mockNative.checkEndpointTarget(...args),
  declareEndpoints: (...args: unknown[]) => mockNative.declareEndpoints(...(args as [])),
  findEndpointCandidates: (...args: unknown[]) => mockNative.findEndpointCandidates(...args),
  grantEndpoint: (...args: unknown[]) => mockNative.grantEndpoint(...args),
  listEndpointGrants: (id?: string) => mockNative.listEndpointGrants(id),
  removeEndpointGrant: (...args: unknown[]) => mockNative.removeEndpointGrant(...(args as [])),
}))
const mockSignOut = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./sign-in", () => ({
  ...jest.requireActual("./sign-in"),
  signOutOfEndpoint: (...args: unknown[]) => mockSignOut(...args),
}))
const mockCloseServer = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/mcp/runtime-gateway", () => ({
  defaultMcpRuntimeGateway: { closeServer: (id: string) => mockCloseServer(id) },
}))
let mockAccount = "account-a"
jest.mock("@/lib/plugin/security/account-runtime-gate", () => ({
  ...jest.requireActual("@/lib/plugin/security/account-runtime-gate"),
  getPluginRuntimeAccountId: () => mockAccount,
}))

import { usePluginStore } from "@/stores/plugin-runtime"

import {
  __resetPendingEndpointsForTesting,
  ADD_TOKEN_TTL_MS,
  confirmEndpoint,
  prepareEndpoint,
  removeEndpoint,
} from "./adding"

const manifest = {
  id: "demo",
  name: "Demo",
  i18n: { locales: { "zh-CN": { server: "模型服务器" } } },
  endpoints: [
    {
      id: "server",
      kind: "http",
      label: "Model server",
      labelKey: "server",
      requests: [{ method: "GET", path: "/v1/models", risk: "read" }],
    },
  ],
} as unknown as PluginManifest

const target = (port: number) => ({ kind: "http" as const, origin: `http://127.0.0.1:${port}` })
const grant = (change: Partial<EndpointGrant> = {}): EndpointGrant => ({
  id: "one",
  pluginId: "demo",
  declarationId: "server",
  target: target(1),
  label: "Model server",
  addedAt: "",
  state: "needs-confirmation",
  isThisHost: true,
  ...change,
})
const base = {
  pluginId: "demo",
  declarationId: "server",
  deviceId: "laptop",
  locale: "zh-CN",
}
const setStatus = (status: string) =>
  usePluginStore.setState({ plugins: { demo: { manifest, status } } } as never)

beforeEach(() => {
  jest.clearAllMocks()
  __resetPendingEndpointsForTesting()
  mockAccount = "account-a"
  setStatus("enabled")
  mockNative.listEndpointGrants.mockResolvedValue([])
  mockNative.findEndpointCandidates.mockResolvedValue([
    { target: target(1), process: "ollama" },
    { target: target(2) },
  ])
  mockNative.checkEndpointTarget.mockImplementation(async (_p, _d, value: string) => ({
    outcome: "usable",
    target: { kind: "http", origin: value },
    isThisHost: true,
  }))
  mockNative.grantEndpoint.mockImplementation(async (request) => ({ ...request, id: "new" }))
})
afterEach(() => jest.useRealTimers())

describe("adding an endpoint", () => {
  it("offers what was found with what the plugin gets, and stores the picked one once", async () => {
    const prepared = await prepareEndpoint(base)
    expect(prepared).toMatchObject({
      pluginName: "Demo",
      label: "模型服务器",
      access: { kind: "http", requests: [{ method: "GET", path: "/v1/models", risk: "read" }] },
      choices: [
        { target: "http://127.0.0.1:1", process: "ollama", isThisHost: true },
        { target: "http://127.0.0.1:2" },
      ],
    })
    const { token } = prepared.choices[1]
    await expect(confirmEndpoint({ token, label: " Box ", deviceId: "laptop" })).resolves.toEqual({
      pluginId: "demo",
      endpointId: "new",
      kind: "http",
    })
    expect(mockNative.grantEndpoint).toHaveBeenCalledWith({
      pluginId: "demo",
      declarationId: "server",
      target: target(2),
      label: "Box",
      expectedAccountId: "account-a",
    })
    await expect(confirmEndpoint({ token, deviceId: "laptop" })).rejects.toMatchObject({
      code: "expired",
    })
  })

  it("takes an answer only from the device that asked, in time and for the same account", async () => {
    jest.useFakeTimers()
    const token = async () => (await prepareEndpoint(base)).choices[0].token
    await expect(
      confirmEndpoint({ token: await token(), deviceId: "phone" })
    ).rejects.toMatchObject({ code: "expired" })
    const late = await token()
    jest.advanceTimersByTime(ADD_TOKEN_TTL_MS)
    await expect(confirmEndpoint({ token: late, deviceId: "laptop" })).rejects.toMatchObject({
      code: "expired",
    })
    const other = await token()
    mockAccount = "account-b"
    await expect(confirmEndpoint({ token: other, deviceId: "laptop" })).rejects.toMatchObject({
      code: "expired",
    })
    expect(mockNative.grantEndpoint).not.toHaveBeenCalled()
  })

  it("says why a typed address cannot be used, and looks for nothing else", async () => {
    mockNative.checkEndpointTarget.mockResolvedValue({
      outcome: "refused",
      reason: "metadata-address",
    })
    const prepared = await prepareEndpoint({ ...base, value: " 169.254.169.254 " })
    expect(prepared).toMatchObject({ choices: [], refused: "metadata-address" })
    expect(mockNative.checkEndpointTarget).toHaveBeenCalledWith("demo", "server", "169.254.169.254")
    expect(mockNative.findEndpointCandidates).not.toHaveBeenCalled()
  })

  it("puts the earlier target first when it is confirmed again, and keeps its id", async () => {
    mockNative.listEndpointGrants.mockResolvedValue([grant({ target: target(2) })])
    const prepared = await prepareEndpoint({ ...base, replaces: "one" })
    expect(prepared.previous).toEqual({ target: "http://127.0.0.1:2", sameTarget: true })
    expect(prepared.choices.map((choice) => choice.target)).toEqual([
      "http://127.0.0.1:2",
      "http://127.0.0.1:1",
    ])
    await confirmEndpoint({ token: prepared.choices[0].token, deviceId: "laptop" })
    expect(mockNative.grantEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ replaces: "one", target: target(2) })
    )
  })

  it("works for a suspended plugin, and not for one that is off or an endpoint that is gone", async () => {
    setStatus("suspended")
    await expect(prepareEndpoint(base)).resolves.toMatchObject({ pluginId: "demo" })
    await expect(prepareEndpoint({ ...base, replaces: "gone" })).rejects.toMatchObject({
      code: "gone",
    })
    setStatus("disabled")
    await expect(prepareEndpoint(base)).rejects.toMatchObject({ code: "gone" })
  })
})

describe("removing an endpoint", () => {
  it("signs out of a service first, also when it does not answer", async () => {
    const service = grant({ target: { kind: "mcp", url: "https://a.example/mcp" }, state: "ready" })
    mockNative.listEndpointGrants.mockResolvedValue([service])
    mockSignOut.mockRejectedValueOnce(new Error("off"))
    await removeEndpoint("demo", "one")
    expect(mockSignOut).toHaveBeenCalledWith("demo", "one")
    expect(mockCloseServer).toHaveBeenCalledWith("endpoint:one")
    expect(mockNative.removeEndpointGrant).toHaveBeenCalledWith("demo", "one")
  })

  it("only forgets a program or an address", async () => {
    mockNative.listEndpointGrants.mockResolvedValue([grant()])
    await removeEndpoint("demo", "one")
    expect(mockSignOut).not.toHaveBeenCalled()
    expect(mockNative.removeEndpointGrant).toHaveBeenCalledWith("demo", "one")
  })
})
