import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

jest.mock("@/lib/mcp/runtime-gateway", () => ({
  defaultMcpRuntimeGateway: { readResource: jest.fn(), getPrompt: jest.fn() },
}))

jest.mock("@/lib/mcp/credentials", () => ({
  resolveMcpSecrets: jest.fn(async (config: unknown) => config),
}))

jest.mock("@/lib/mcp/credential-resolver", () => ({
  resolveMcpRuntimeCredential: jest.fn(async (server: unknown) => ({ server })),
}))

const mockDb = {
  paused: false,
  servers: [] as McpServer[],
  cache: [] as McpCapabilityCacheRow[],
  onRead: undefined as (() => void) | undefined,
}
const mockConnection = () => ({
  status: mockDb.paused ? "suspended" : "connected",
  providerRef: { kind: "mcp", serverId: "ok" },
  pluginId: "figma-plugin",
  serviceId: "figma",
  providerId: "desktop",
  providerFingerprint: "fp",
  enabledSurfaces: ["chat"],
})
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    serviceConnections: {
      get: async () => mockConnection(),
      bulkGet: async (ids: string[]) => ids.map(mockConnection),
    },
    mcpServers: {
      toArray: async () => {
        mockDb.onRead?.()
        return mockDb.servers
      },
      get: async (id: string) => {
        mockDb.onRead?.()
        return mockDb.servers.find((row) => row.id === id)
      },
    },
    mcpCapabilityCache: {
      toArray: async () => mockDb.cache,
      where: () => ({
        equals: (id: string) => ({
          toArray: async () => mockDb.cache.filter((row) => row.serverId === id),
        }),
      }),
    },
  }),
}))

const mockRegistryRow = jest.fn()
jest.mock("@/lib/db/mcp-servers", () => ({
  getMcpServer: (id: string) => mockRegistryRow(id),
}))

import {
  __clearDocsProvidersForTests,
  getDocsProvider,
  type RemoteDocRef,
} from "@/lib/docs-providers"
import {
  __resetSlashCommandsForTesting,
  dispatchSlashCommand,
  listSlashCommands,
} from "@/lib/slash-commands/registry"
import { defaultMcpRuntimeGateway } from "@/lib/mcp/runtime-gateway"
import { resolveMcpRuntimeCredential } from "@/lib/mcp/credential-resolver"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { PersonalCredentialRefusedError } from "@/lib/execution/personal-credential"
import { withHostCommandExecution } from "@/lib/plugin/core/invocation-identity"
import { bumpAccountEpoch, runRegisteredAccountTeardownHooks } from "@/lib/accounts/switch-barrier"
import { getPluginSlashCommands } from "@/lib/slash-commands/plugin-commands"
import { withDirectSlashInvocation } from "@/lib/slash-commands/registry"
import type { SlashContext } from "@/lib/slash-commands/builtin"
import {
  __resetManagedMcpChatSurfacesForTesting,
  hydrateMcpChatSurfaces,
  hydrateMcpChatSurfacesForServer,
  syncManagedMcpChatSurfaces,
  syncMcpChatSurfaces,
  unregisterManagedMcpChatSurfacesByPlugin,
  unregisterMcpChatSurfaces,
} from "./mcp-chat"

const resolveCredential = resolveMcpRuntimeCredential as jest.Mock

const readResource = defaultMcpRuntimeGateway.readResource as jest.Mock
const getPrompt = defaultMcpRuntimeGateway.getPrompt as jest.Mock

const server = {
  id: "server-1",
  name: "Figma Local",
  displayName: "Figma Desktop",
  transport: "http",
  config: { url: "http://127.0.0.1:3845/mcp" },
  enabled: true,
  managedBy: {
    pluginId: "figma-plugin",
    serviceId: "figma",
    providerId: "desktop",
    contributionId: "figma-local",
    sourceVersion: "1.0.0",
    specFingerprint: "fp",
  },
  createdAt: 1,
  updatedAt: 1,
} as McpServer

const discovery = {
  resources: [
    {
      uri: "figma://file/abc",
      name: "Checkout design",
      description: "Selected frame",
      mimeType: "text/markdown",
    },
  ],
  prompts: [
    {
      name: "implement",
      description: "Prepare implementation context",
      arguments: [{ name: "framework", required: true }],
    },
  ],
} satisfies Pick<McpCapabilityCacheRow, "resources" | "prompts">

describe("managed MCP chat surfaces", () => {
  beforeEach(() => {
    __resetManagedMcpChatSurfacesForTesting()
    __clearDocsProvidersForTests()
    __resetSlashCommandsForTesting()
    jest.clearAllMocks()
    mockRegistryRow.mockResolvedValue(server)
  })

  it("projects resources into the remote-document attachment path", async () => {
    readResource.mockResolvedValue({
      contents: [{ uri: "figma://file/abc", text: "# Checkout", mimeType: "text/markdown" }],
    })
    syncManagedMcpChatSurfaces(server, discovery)

    const provider = getDocsProvider("mcp:server-1")
    expect(await provider?.listAccounts()).toEqual([{ id: "server-1", label: "Figma Desktop" }])
    expect(await provider?.search?.("checkout", { accountId: "server-1", limit: 10 })).toEqual([
      expect.objectContaining({ id: "figma://file/abc", kind: "resource" }),
    ])
    const ref = {
      providerId: "mcp:server-1",
      kind: "resource",
      id: "figma://file/abc",
      title: "Checkout design",
    } satisfies RemoteDocRef
    await expect(provider?.fetch(ref, { accountId: "server-1" })).resolves.toMatchObject({
      text: "# Checkout",
      format: "markdown",
    })
    expect(readResource).toHaveBeenCalledWith(
      expect.objectContaining({ uri: "figma://file/abc", surface: "chat", interactive: true })
    )
  })

  it("projects prompts as namespaced commands and preserves provenance", async () => {
    getPrompt.mockResolvedValue({
      messages: [{ role: "user", content: { type: "text", text: "Use React" } }],
    })
    syncManagedMcpChatSurfaces(server, discovery)

    expect(listSlashCommands()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mcp__figma_local__implement", pluginId: "figma-plugin" }),
      ])
    )
    const result = await dispatchSlashCommand(
      '/external-mcp:server-1:implement {"framework":"React"}',
      { sessionId: "session-1" }
    )
    expect(result?.message).toContain('<mcp_prompt server="Figma Local" prompt="implement">')
    expect(result?.message).toContain("Use React")
    expect(getPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: "session-1",
        promptName: "implement",
        arguments: { framework: "React" },
      })
    )
  })

  it("fails closed on missing prompt arguments and cleans up by plugin", async () => {
    syncManagedMcpChatSurfaces(server, discovery)
    await expect(dispatchSlashCommand("/external-mcp:server-1:implement")).rejects.toThrow(
      /Missing required/
    )
    expect(unregisterManagedMcpChatSurfacesByPlugin("figma-plugin")).toBe(1)
    expect(getDocsProvider("mcp:server-1")).toBeUndefined()
    expect(listSlashCommands()).toEqual([])
  })

  it("hands the gateway the current Registry row, not the snapshot from registration", async () => {
    syncManagedMcpChatSurfaces(server, discovery)
    const disabled = { ...server, enabled: false }
    mockRegistryRow.mockResolvedValue(disabled)
    getPrompt.mockResolvedValue({ messages: [] })
    readResource.mockResolvedValue({ contents: [{ uri: "figma://file/abc", text: "x" }] })

    await dispatchSlashCommand('/external-mcp:server-1:implement {"framework":"React"}')
    await getDocsProvider("mcp:server-1")?.fetch(
      { providerId: "mcp:server-1", kind: "resource", id: "figma://file/abc", title: "x" },
      { accountId: "server-1" }
    )
    expect(getPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ server: expect.objectContaining({ enabled: false }) })
    )
    expect(readResource).toHaveBeenCalledWith(
      expect.objectContaining({ server: expect.objectContaining({ enabled: false }) })
    )
  })

  it("refuses once the server has been deleted", async () => {
    syncManagedMcpChatSurfaces(server, discovery)
    mockRegistryRow.mockResolvedValue(undefined)
    await expect(
      dispatchSlashCommand('/external-mcp:server-1:implement {"framework":"React"}')
    ).rejects.toThrow(/no longer configured/)
    expect(getPrompt).not.toHaveBeenCalled()
  })

  it("projects resources and prompts for ordinary user-configured enabled servers too (F9)", () => {
    const userServer = { ...server, id: "user-srv-1", name: "User Docs", managedBy: undefined }
    syncMcpChatSurfaces(userServer, discovery)
    expect(getDocsProvider("mcp:user-srv-1")).toBeDefined()
    expect(listSlashCommands()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mcp__user_docs__implement", source: "builtin" }),
      ])
    )
    expect(unregisterMcpChatSurfaces("user-srv-1")).toBe(true)
    expect(getDocsProvider("mcp:user-srv-1")).toBeUndefined()
  })

  it("hides resource accounts once the live Registry row is disabled", async () => {
    syncMcpChatSurfaces(server, discovery)
    mockRegistryRow.mockResolvedValue({ ...server, enabled: false })
    expect(await getDocsProvider("mcp:server-1")?.listAccounts()).toEqual([])
  })

  it("attaches the OAuth credential under the caller's own proof for an @resource read", async () => {
    readResource.mockResolvedValue({ contents: [{ uri: "figma://file/abc", text: "x" }] })
    syncMcpChatSurfaces(server, discovery)
    const ref = {
      providerId: "mcp:server-1",
      kind: "resource",
      id: "figma://file/abc",
      title: "x",
    } satisfies RemoteDocRef

    await getDocsProvider("mcp:server-1")?.fetch(ref, {
      accountId: "server-1",
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })

    expect(resolveCredential).toHaveBeenCalledWith(expect.objectContaining({ id: "server-1" }), {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
  })

  it("decides the sign-in on the saved row, whose secrets are still references", async () => {
    // A static credential behind a secret reference stays in the service lane.
    // Resolved first, it read as a header like any other.
    const headers = { Authorization: { secretRef: "mcp/server-1/headers/Authorization" } }
    const saved = { ...server, config: { ...server.config, headers } } as unknown as McpServer
    mockRegistryRow.mockResolvedValueOnce(saved)
    readResource.mockResolvedValue({ contents: [{ uri: "figma://file/abc", text: "x" }] })
    syncMcpChatSurfaces(server, discovery)
    await getDocsProvider("mcp:server-1")?.fetch(
      { providerId: "mcp:server-1", kind: "resource", id: "figma://file/abc", title: "x" },
      { accountId: "server-1", credentialContext: { localAuthorization: LOCAL_PERSON_RUN } }
    )
    expect(resolveCredential).toHaveBeenLastCalledWith(saved, expect.anything())
  })

  it("surfaces a refused credential instead of sending the read unauthenticated", async () => {
    syncMcpChatSurfaces(server, discovery)
    resolveCredential.mockRejectedValueOnce(
      new PersonalCredentialRefusedError({
        ok: false,
        source: "mcp-oauth",
        reason: "missing-identity",
      })
    )

    await expect(
      getDocsProvider("mcp:server-1")?.fetch(
        { providerId: "mcp:server-1", kind: "resource", id: "figma://file/abc", title: "x" },
        { accountId: "server-1" }
      )
    ).rejects.toBeInstanceOf(PersonalCredentialRefusedError)
    expect(readResource).not.toHaveBeenCalled()
  })

  it("acts for the local person when the composer runs the prompt command itself", async () => {
    getPrompt.mockResolvedValue({ messages: [] })
    syncManagedMcpChatSurfaces(server, discovery)
    const command = getPluginSlashCommands().find((c) => c.name === "mcp__figma_local__implement")
    const pushSystemMessage = jest.fn()

    await command!.handler!({
      activeSessionId: "session-1",
      args: '{"framework":"React"}',
      pushSystemMessage,
    } as unknown as SlashContext)

    expect(resolveCredential).toHaveBeenCalledWith(expect.anything(), {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN, sessionId: "session-1" },
    })
    expect(pushSystemMessage).toHaveBeenCalled()
  })

  it("acts for the bound run when the agent's SlashCommand tool runs the prompt", async () => {
    getPrompt.mockResolvedValue({ messages: [] })
    syncManagedMcpChatSurfaces(server, discovery)
    const context = { sessionId: "session-1" }

    await withHostCommandExecution(
      context,
      { sessionId: "session-1", executionRunId: "run-1" },
      () => dispatchSlashCommand('/external-mcp:server-1:implement {"framework":"React"}', context)
    )

    expect(resolveCredential).toHaveBeenCalledWith(expect.anything(), {
      credentialContext: { sessionId: "session-1", executionRunId: "run-1" },
    })
  })

  it("acts for nobody when a plugin dispatches the prompt or forwards another command's proof", async () => {
    getPrompt.mockResolvedValue({ messages: [] })
    syncManagedMcpChatSurfaces(server, discovery)

    await dispatchSlashCommand('/external-mcp:server-1:implement {"framework":"React"}', {
      sessionId: "session-1",
    })
    const forwarded = { sessionId: "session-1" }
    await withDirectSlashInvocation(forwarded, "some-plugin.other-command", () =>
      dispatchSlashCommand('/external-mcp:server-1:implement {"framework":"React"}', forwarded)
    )

    expect(resolveCredential).toHaveBeenNthCalledWith(1, expect.anything(), {
      credentialContext: undefined,
    })
    expect(resolveCredential).toHaveBeenNthCalledWith(2, expect.anything(), {
      credentialContext: undefined,
    })
  })

  it("offers no entry points for a server awaiting review or blocked", () => {
    syncMcpChatSurfaces({ ...server, trust: { state: "pending" } }, discovery)
    syncMcpChatSurfaces({ ...server, id: "server-2", trust: { state: "blocked" } }, discovery)
    expect(getDocsProvider("mcp:server-1")).toBeUndefined()
    expect(getDocsProvider("mcp:server-2")).toBeUndefined()
    expect(listSlashCommands()).toEqual([])
  })

  it("takes every projected surface down when the profile locks or switches", async () => {
    syncMcpChatSurfaces(server, discovery)
    syncMcpChatSurfaces({ ...server, id: "server-2", managedBy: undefined }, discovery)

    await runRegisteredAccountTeardownHooks()

    expect(getDocsProvider("mcp:server-1")).toBeUndefined()
    expect(getDocsProvider("mcp:server-2")).toBeUndefined()
    expect(listSlashCommands()).toEqual([])
  })
})

describe("MCP chat surface hydration", () => {
  const row = (serverId: string): McpCapabilityCacheRow =>
    ({
      id: `${serverId}:fp`,
      serverId,
      fingerprint: "fp",
      tools: [],
      ...discovery,
      expiresAt: 0,
      updatedAt: 1,
    }) as McpCapabilityCacheRow

  beforeEach(() => {
    __resetManagedMcpChatSurfacesForTesting()
    __clearDocsProvidersForTests()
    __resetSlashCommandsForTesting()
    mockDb.paused = false
    mockDb.onRead = undefined
    mockDb.servers = []
    mockDb.cache = []
  })

  it("restores only servers that can run", async () => {
    mockDb.servers = [
      { ...server, id: "ok" },
      { ...server, id: "pending", trust: { state: "pending" } },
      { ...server, id: "blocked", trust: { state: "blocked" } },
      { ...server, id: "off", enabled: false },
    ]
    mockDb.cache = ["ok", "pending", "blocked", "off"].map(row)

    await expect(hydrateMcpChatSurfaces()).resolves.toBe(1)
    expect(getDocsProvider("mcp:ok")).toBeDefined()
    expect(getDocsProvider("mcp:pending")).toBeUndefined()
    expect(getDocsProvider("mcp:blocked")).toBeUndefined()
    expect(getDocsProvider("mcp:off")).toBeUndefined()
  })

  it("keeps cached managed commands and resource mentions withdrawn while paused", async () => {
    mockDb.servers = [
      { ...server, id: "ok" },
      { ...server, id: "personal", name: "Personal", managedBy: undefined },
    ]
    mockDb.cache = [row("ok"), row("personal")]
    mockDb.paused = true
    await expect(hydrateMcpChatSurfaces()).resolves.toBe(1)
    await expect(hydrateMcpChatSurfacesForServer("ok")).resolves.toBe(false)
    expect(getDocsProvider("mcp:ok")).toBeUndefined()
    expect(getDocsProvider("mcp:personal")).toBeDefined()
    expect(listSlashCommands().map((command) => command.id)).not.toContain(
      "external-mcp:ok:implement"
    )
  })

  it("drops a hydration that finished after the profile was locked", async () => {
    mockDb.servers = [{ ...server, id: "ok" }]
    mockDb.cache = [row("ok")]
    mockDb.onRead = () => void bumpAccountEpoch()

    await expect(hydrateMcpChatSurfaces()).resolves.toBe(0)
    await expect(hydrateMcpChatSurfacesForServer("ok")).resolves.toBe(false)
    expect(getDocsProvider("mcp:ok")).toBeUndefined()
  })
})
