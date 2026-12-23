jest.mock("@/lib/db/characters", () => ({
  listCharacters: jest.fn(async () => [{ id: "char-1", name: "Raw" }]),
  listCharactersByIds: jest.fn(async (ids: string[]) =>
    ids.map((id) => ({ id, name: "VariantOverlaid" }))
  ),
}))
jest.mock("@/lib/db/twins", () => ({ listTwins: jest.fn(async () => []) }))
jest.mock("@/lib/db/skills", () => ({ listSkills: jest.fn(async () => []) }))
jest.mock("@/lib/db/teams", () => ({ listTeams: jest.fn(async () => []) }))
jest.mock("@/lib/db/adapter-instances", () => ({
  ...jest.requireActual("@/lib/db/adapter-instances"),
  listAdapterInstances: jest.fn(async () => [
    {
      id: "inst-1",
      type: "feishu",
      credentialsRef: "keyring://secret-ref",
      outboundRecipients: ["user-secret"],
    },
  ]),
}))
jest.mock("@/lib/db/mcp-servers", () => ({
  listMcpServers: jest.fn(async () => [
    {
      id: "mcp-1",
      name: "demo",
      transport: "stdio",
      enabled: true,
      config: {
        command: "npx",
        env: { API_KEY: "sk-secret" },
        headers: { Authorization: "Bearer x" },
      },
    },
  ]),
}))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn(async () => [
    {
      id: "other",
      manifest: {
        configSchema: {
          type: "object",
          properties: { apiKey: { type: "string", secret: true }, region: { type: "string" } },
        },
      },
      config: { apiKey: "sk-other", region: "eu" },
    },
    {
      id: "bare",
      manifest: {},
      storage: { cursor: "1" },
      pythonHostSettings: { env: { TOKEN: "secret" } },
      readme: "# Long",
      licenseText: "MIT",
    },
  ]),
}))

import { listCharactersByIds } from "@/lib/db/characters"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"

import { createResourcesAPI } from "./resources-api"

const PLUGIN_ID = "test-plugin"

describe("createResourcesAPI", () => {
  beforeEach(() => {
    resetPermissionGuard()
    getPermissionGuard().registerPlugin(PLUGIN_ID, ["database:read"])
  })

  it("publishes every resource lookup through one host-owned API", () => {
    expect(Object.keys(createResourcesAPI(PLUGIN_ID)).sort()).toEqual(
      [
        "listAdapterInstances",
        "listCharacters",
        "listMcpServers",
        "listPlugins",
        "listSkills",
        "listTeams",
        "listTwins",
      ].sort()
    )
  })

  it("refuses a plugin that did not declare database:read", () => {
    getPermissionGuard().registerPlugin("unprivileged", [])
    expect(() => createResourcesAPI("unprivileged").listMcpServers()).toThrow()
  })

  it("strips credentialsRef/outboundRecipients, redacts MCP env/headers, and resolves characters through variants", async () => {
    const api = createResourcesAPI(PLUGIN_ID)

    const characters = await api.listCharacters()
    expect(listCharactersByIds).toHaveBeenCalledWith(["char-1"])
    expect(characters).toEqual([{ id: "char-1", name: "VariantOverlaid" }])

    const instances = await api.listAdapterInstances()
    expect(instances).toEqual([{ id: "inst-1", type: "feishu" }])
    expect(instances[0]).not.toHaveProperty("credentialsRef")
    expect(instances[0]).not.toHaveProperty("outboundRecipients")

    const plugins = await api.listPlugins()
    expect(plugins[0].config).toEqual({ region: "eu" })
    expect(plugins[1]).toEqual({ id: "bare", manifest: {} })

    const servers = await api.listMcpServers()
    expect(servers[0].config).toEqual({ command: "npx" })
    expect(servers[0].config).not.toHaveProperty("env")
    expect(servers[0].config).not.toHaveProperty("headers")
  })
})
