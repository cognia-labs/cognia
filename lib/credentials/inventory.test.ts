import type { AppSettings, McpServer } from "@cognia/agent-config-types"

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn() }))
jest.mock("@/lib/db/mcp-servers", () => ({ listMcpServers: jest.fn() }))
jest.mock("@/lib/project-environment/project-secrets", () => ({ listProjectSecrets: jest.fn() }))
jest.mock("@/lib/remote-host/host-secrets", () => ({ listHostSecrets: jest.fn() }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => false) }))

import { getSettings } from "@/lib/db/settings"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { listProjectSecrets } from "@/lib/project-environment/project-secrets"
import { isTauri } from "@/lib/tauri"
import { buildCredentialInventory, loadCredentialInventory } from "./inventory"

const SECRET_MARKER = "sk-never-leak-into-inventory-value"

describe("buildCredentialInventory (F8)", () => {
  it("aggregates value-free metadata across credential types without exposing any secret values", () => {
    const settings: Partial<AppSettings> = {
      providerSettings: {
        openai: { providerId: "openai", enabled: true, apiKey: SECRET_MARKER },
      } as unknown as AppSettings["providerSettings"],
      searchProviders: {
        tavily: {
          providerId: "tavily",
          enabled: true,
          priority: 1,
          apiKey: `${SECRET_MARKER}-search`,
          apiKeys: [`${SECRET_MARKER}-pool`],
        },
      } as unknown as AppSettings["searchProviders"],
      skillsShToken: `${SECRET_MARKER}-skills`,
      turnServers: [{ urls: "turn:relay.example:3478", credential: "kr:turn-1" }],
      turnProvider: { kind: "cloudflare-calls", cloudflareKeyId: "cf-1", secretRef: "kr:cf-1" },
    }
    const mcpServers: McpServer[] = [
      {
        id: "mcp-1",
        name: "GitHub MCP",
        transport: "stdio",
        enabled: true,
        config: {
          command: "npx",
          env: { GITHUB_TOKEN: { secretRef: "mcp/mcp-1/env/GITHUB_TOKEN" } },
        },
      } as unknown as McpServer,
    ]

    const items = buildCredentialInventory({
      settings,
      mcpServers,
      provisionedTurn: {
        servers: [],
        updatedAt: 1000,
        expiresAt: 500,
        expired: true,
      },
      browserPasswordCount: 12,
      hostSecrets: [
        {
          hostId: "host-a",
          hostLabel: "Work Mac",
          entries: [{ kind: "provider", name: "anthropic", setAt: 2000, setBy: null } as never],
        },
      ],
      projectSecrets: [
        { name: "DATABASE_URL", revision: "rev-1", setAt: 3000, authorizedWorkspaces: ["/repo"] },
      ],
      now: 1500,
    })

    expect(JSON.stringify(items)).not.toContain(SECRET_MARKER)
    expect(items.map((item) => item.category)).toEqual([
      "provider",
      "search",
      "skills",
      "mcp",
      "turn",
      "host",
      "project",
      "browser",
    ])
    const turnItem = items.find((item) => item.category === "turn")
    expect(turnItem?.status).toBe("expired")
    const browserItem = items.find((item) => item.category === "browser")
    expect(browserItem?.count).toBe(12)
  })

  it("flags project secrets with no authorized workspaces as attention", () => {
    const items = buildCredentialInventory({
      settings: {},
      projectSecrets: [{ name: "ORPHAN_SECRET", authorizedWorkspaces: [] }],
    })
    expect(items).toHaveLength(1)
    expect(items[0].status).toBe("attention")
  })

  it("loadCredentialInventory reads project secrets via canonical listProjectSecrets without leaking values", async () => {
    jest.mocked(getSettings).mockResolvedValue({
      skillsShToken: `${SECRET_MARKER}-live`,
    } as AppSettings)
    jest.mocked(listMcpServers).mockResolvedValue([])
    jest
      .mocked(listProjectSecrets)
      .mockResolvedValue([
        { name: "NPM_TOKEN", revision: "rev-live", authorizedWorkspaces: ["/repo"] },
      ])

    jest.mocked(isTauri).mockReturnValueOnce(true)
    const listBrowserPasswords = jest.fn(async () => [{ id: "cred-1" }, { id: "cred-2" }])

    const items = await loadCredentialInventory({ listBrowserPasswords })
    expect(listProjectSecrets).toHaveBeenCalledTimes(1)
    expect(listBrowserPasswords).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(items)).not.toContain(SECRET_MARKER)
    expect(items.map((item) => item.category)).toEqual(["skills", "project", "browser"])
    expect(items.find((item) => item.category === "browser")?.count).toBe(2)
  })
})
