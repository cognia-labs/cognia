/**
 * @jest-environment node
 */
import type { McpServer } from "@cognia/agent-config-types"
import { buildServiceViews, orphanServiceConnections } from "./service-view"
import type { RegisteredExternalService } from "./catalog"
import type {
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"

/** The bundled Figma manifest, trimmed to what this projection reads. */
const figma: RegisteredExternalService = {
  pluginId: "figma-external-service",
  definition: {
    id: "figma",
    label: "Figma",
    description: "Design context and canvas editing.",
    icon: "🎨",
    skillIds: ["figma-use", "figma-design-to-code"],
    fallbackPolicy: "never",
    providers: [
      {
        id: "remote",
        kind: "mcp",
        contributionId: "figma-remote",
        priority: 100,
        surfaces: ["chat", "workflow"],
        availability: "vendor-pending",
      },
      {
        id: "desktop",
        kind: "mcp",
        contributionId: "figma-desktop",
        priority: 90,
        surfaces: ["chat", "workflow"],
        availability: "supported",
      },
    ],
  },
}

function connection(
  providerId: string,
  status: ServiceConnectionStatus,
  serverId = `srv-${providerId}`
): ServiceConnection {
  return {
    id: `plugin:figma-external-service:figma:${providerId}:account`,
    pluginId: "figma-external-service",
    serviceId: "figma",
    providerId,
    runtimeTargetId: "local",
    accountLabel: `Figma ${providerId}`,
    status,
    providerFingerprint: "fp",
    providerRef: { kind: "mcp", serverId },
    enabledSurfaces: ["chat"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

describe("buildServiceViews", () => {
  const server: McpServer = {
    id: "srv-desktop",
    name: "desktop",
    transport: "http",
    config: { url: "http://127.0.0.1:3845/mcp" },
    enabled: true,
    trust: { state: "trusted" },
    revision: 2,
    credentialVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    managedBy: {
      pluginId: figma.pluginId,
      serviceId: "figma",
      providerId: "desktop",
      contributionId: "figma-desktop",
      sourceVersion: "1",
      specFingerprint: "fp",
    },
  }
  const runtime = {
    gateway: "local" as const,
    revision: 1,
    servers: new Map([[server.id, server]]),
    checks: new Map(),
  }

  it.each(["pending", "connected", "suspended"] as const)(
    "blocks vendor-pending even when a saved row is %s",
    (state) => {
      const [view] = buildServiceViews([figma], [connection("remote", state)], runtime)
      expect(view.connected).toBe(false)
      expect(view.awaitingReview).toBe(false)
      expect(view.providers[0]).toMatchObject({
        state: "blocked",
        action: { kind: "blocked-upstream" },
      })
      expect(view.providers[0].mcp?.testKey).toBeUndefined()
    }
  )

  // M09: a deleted server left a review link to nothing.
  it.each([
    ["its connection is left", [connection("desktop", "pending")]],
    ["nothing is left", []],
  ])("offers to set a missing managed server up again when %s", (_name, rows) => {
    const show = (context: Parameters<typeof buildServiceViews>[2]) =>
      buildServiceViews([figma], rows, context)[0]
    const gone = { ...runtime, servers: new Map() }
    expect(show(gone).providers[1].action).toEqual({ kind: "provision" })
    expect(show(gone).awaitingReview).toBe(false)
    // Only the desktop can create the server, and only for an admitted vendor.
    expect(show({ ...gone, gateway: "paired" }).providers[1].action).toEqual({ kind: "none" })
    expect(show(gone).providers[0].action).toEqual({ kind: "blocked-upstream" })
  })

  it("passes on why a check never reached the server", () => {
    const rows = [connection("desktop", "pending")]
    const key = buildServiceViews([figma], rows, runtime)[0].providers[1].mcp!.testKey!
    const checks = new Map([[key, { state: "failed" as const, refusal: "changed" as const }]])
    expect(
      buildServiceViews([figma], rows, { ...runtime, checks })[0].providers[1].mcp
    ).toMatchObject({ state: "failed", refusal: "changed" })
  })

  it("requires a current desktop, server review, and a successful nonempty test", () => {
    const saved = [connection("desktop", "connected")]
    const show = (context: Parameters<typeof buildServiceViews>[2]) =>
      buildServiceViews([figma], saved, context)[0]
    for (const gateway of ["missing", "paired"] as const) {
      const view = show({ ...runtime, gateway })
      expect(view.connected).toBe(false)
      expect(view.providers[1].mcp).toMatchObject({ gateway, state: "desktop" })
      expect(view.providers[1].mcp?.testKey).toBeUndefined()
    }
    for (const current of [
      { ...server, enabled: false },
      { ...server, trust: { state: "pending" as const } },
      { ...server, managedBy: { ...server.managedBy!, specFingerprint: "changed" } },
    ]) {
      const view = show({ ...runtime, servers: new Map([[server.id, current]]) })
      expect(view.connected).toBe(false)
      expect(view.providers[1].mcp?.testKey).toBeUndefined()
    }
    const unknown = show(runtime)
    expect(unknown.connected).toBe(false)
    const key = unknown.providers[1].mcp?.testKey
    expect(key).toBeTruthy()
    const checked = {
      ...runtime,
      checks: new Map([[key!, { state: "verified" as const, count: 3 }]]),
    }
    expect(show(checked).connected).toBe(true)
    expect(show({ ...checked, revision: 2 }).connected).toBe(false)
    expect(
      show({ ...checked, servers: new Map([[server.id, { ...server, credentialVersion: 2 }]]) })
        .connected
    ).toBe(false)
    expect(
      show({
        ...checked,
        servers: new Map([
          [server.id, { ...server, config: { url: "https://elsewhere.example.test" } }],
        ]),
      }).connected
    ).toBe(false)
    expect(
      buildServiceViews([figma], [connection("desktop", "suspended")], checked)[0].providers[1].mcp
        ?.testKey
    ).toBeUndefined()
  })

  it("keeps account keys distinct and stable across ordering, labels and status changes", () => {
    const service: RegisteredExternalService = {
      ...figma,
      definition: {
        ...figma.definition,
        providers: [{ ...figma.definition.providers[0], kind: "integration" }],
      },
    }
    const accounts: ServiceConnection[] = ["a", "b"].map((id) => ({
      ...connection("remote", "connected"),
      id,
      accountLabel: id,
      providerRef: { kind: "integration", accountId: id, authConnectionRef: `host-${id}` },
    }))
    const first = buildServiceViews([service], accounts)
    expect(first).toHaveLength(2)
    expect(new Set(first.map((view) => view.key)).size).toBe(2)
    const changed = buildServiceViews(
      [service],
      accounts.toReversed().map((row) => ({
        ...row,
        status: "needs-auth",
        accountLabel: "Renamed",
      }))
    )
    expect(changed.map((view) => view.key).sort()).toEqual(first.map((view) => view.key).sort())
    for (const view of first) {
      expect(view.key).toContain(
        view.providers[0].connection!.providerRef.kind === "integration"
          ? `host-${view.providers[0].connection!.id}`
          : "unreachable"
      )
    }
  })
  it("keeps one entry per service rather than one per provider", () => {
    // The defect this replaces: Figma showed up as two unrelated flat rows.
    const [view] = buildServiceViews([figma], [connection("remote", "pending")])
    expect(view.key).toBe("figma-external-service:figma")
    expect(view.label).toBe("Figma")
    expect(view.providers).toHaveLength(2)
  })

  it("orders providers by descending priority, the order the router tries", () => {
    const [view] = buildServiceViews([figma], [])
    expect(view.providers.map((p) => p.providerId)).toEqual(["remote", "desktop"])
  })

  it("sends a pending managed MCP connection to its server review", () => {
    const [view] = buildServiceViews([figma], [connection("desktop", "pending", "srv-1")])
    const desktop = view.providers.find((p) => p.providerId === "desktop")
    expect(desktop?.action).toEqual({ kind: "review", serverId: "srv-1" })
    expect(view.awaitingReview).toBe(true)
    expect(view.connected).toBe(false)
  })

  it("treats needs-auth as a review too, not as a dead end", () => {
    const [view] = buildServiceViews([figma], [connection("desktop", "needs-auth", "srv-1")])
    expect(view.providers.find((p) => p.providerId === "desktop")?.action).toEqual({
      kind: "review",
      serverId: "srv-1",
    })
  })

  it("switches to manage once the connection is live", () => {
    const [view] = buildServiceViews([figma], [connection("desktop", "connected", "srv-1")])
    expect(view.providers.find((p) => p.providerId === "desktop")?.action).toEqual({
      kind: "manage",
      serverId: "srv-1",
    })
    expect(view.connected).toBe(true)
    expect(view.awaitingReview).toBe(false)
  })

  it("is connected as soon as ONE interchangeable provider is", () => {
    const [view] = buildServiceViews(
      [figma],
      [connection("remote", "pending"), connection("desktop", "connected")]
    )
    expect(view.connected).toBe(true)
  })

  it("offers resume, not review, for a paused connection", () => {
    const [view] = buildServiceViews([figma], [connection("desktop", "suspended")])
    expect(view.providers.find((p) => p.providerId === "desktop")?.action).toEqual({
      kind: "resume",
    })
  })

  it("names the vendor as the blocker when nothing was provisioned", () => {
    // `vendor-pending` with no connection row is the resting state for Figma
    // Remote. A button here would fail, so the row says who we are waiting on.
    const [view] = buildServiceViews([figma], [])
    expect(view.providers.find((p) => p.providerId === "remote")?.action).toEqual({
      kind: "blocked-upstream",
    })
    expect(view.providers.find((p) => p.providerId === "desktop")?.action).toEqual({ kind: "none" })
  })

  it("reports not-connected as a state distinct from any connection status", () => {
    const [view] = buildServiceViews([figma], [])
    expect(view.providers.map((p) => p.state)).toEqual(["not-connected", "not-connected"])
  })

  it("defaults an undeclared availability to supported", () => {
    const bare: RegisteredExternalService = {
      pluginId: "p",
      definition: {
        id: "s",
        label: "S",
        fallbackPolicy: "never",
        providers: [
          { id: "only", kind: "mcp", contributionId: "c", priority: 1, surfaces: ["chat"] },
        ],
      },
    }
    expect(buildServiceViews([bare], [])[0].providers[0].availability).toBe("supported")
  })

  it("ignores a connection belonging to a different service", () => {
    const foreign: ServiceConnection = { ...connection("desktop", "connected"), serviceId: "other" }
    const [view] = buildServiceViews([figma], [foreign])
    expect(view.connected).toBe(false)
    expect(view.providers.every((p) => p.connection === null)).toBe(true)
  })
})

describe("buildServiceViews at scale", () => {
  it("reads each connection a fixed number of times, however many accounts a service has", () => {
    const service: RegisteredExternalService = {
      pluginId: "crm",
      definition: {
        id: "crm",
        label: "CRM",
        fallbackPolicy: "never",
        providers: [
          {
            id: "api",
            kind: "integration",
            contributionId: "crm",
            priority: 1,
            surfaces: ["chat"],
          },
        ],
      },
    }
    const readsFor = (accounts: number) => {
      let reads = 0
      const rows = Array.from({ length: accounts }, (_, i) => {
        const row = {
          ...connection("api", "connected"),
          id: `row-${i}`,
          pluginId: "crm",
          serviceId: "crm",
        }
        return Object.defineProperty(row, "providerRef", {
          get: () => {
            reads += 1
            return { kind: "integration", accountId: `account-${i}` }
          },
        }) as ServiceConnection
      })
      const views = buildServiceViews([service], rows)
      expect(views).toHaveLength(accounts)
      expect(new Set(views.map((view) => view.providers[0]?.connection?.id)).size).toBe(accounts)
      return reads / accounts
    }
    expect(readsFor(200)).toBe(readsFor(20))
  })
})

describe("orphanServiceConnections", () => {
  const website: ServiceConnection = {
    id: "user:site",
    serviceId: "acme-admin",
    providerId: "browser",
    runtimeTargetId: "local",
    accountLabel: "Acme Admin",
    status: "connected",
    providerFingerprint: "fp",
    providerRef: {
      kind: "browser",
      profileId: "p",
      workspaceId: "w",
      allowedDomains: ["acme.com"],
      allowUploads: false,
      allowDownloads: false,
    },
    enabledSurfaces: ["chat"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }

  it("keeps a hand-connected website, which has no catalog definition", () => {
    expect(orphanServiceConnections([figma], [website])).toEqual([website])
  })

  it("keeps a row whose owning plugin no longer declares that provider", () => {
    // Uninstalling a plugin can leave rows behind. This section is the only
    // place they can still be seen and paused.
    const stale = { ...connection("gone", "connected") }
    expect(orphanServiceConnections([figma], [stale])).toEqual([stale])
  })

  it("drops rows the catalog does account for", () => {
    expect(orphanServiceConnections([figma], [connection("desktop", "connected")])).toEqual([])
  })
})
