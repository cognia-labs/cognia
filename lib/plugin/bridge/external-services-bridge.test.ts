import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import {
  __resetExternalServiceCatalogForTesting,
  listExternalCapabilities,
  listExternalServices,
} from "@/lib/external-services/catalog"
import {
  registerExternalServicesForPlugin,
  unregisterExternalServicesForPlugin,
} from "./external-services-bridge"

const mockProject = jest.fn(async (_pluginId: string) => 0)
jest.mock("@/lib/external-services/openapi/services", () => ({
  projectOpenApiServices: (pluginId: string) => mockProject(pluginId),
}))

beforeEach(() => {
  __resetExternalServiceCatalogForTesting()
  mockProject.mockClear()
})

function manifest(): PluginManifest {
  return {
    id: "delivery",
    name: "Delivery",
    version: "1.0.0",
    description: "External services test plugin",
    type: "frontend",
    main: "index.ts",
    capabilities: ["integrations"],
    integrations: [
      {
        id: "github",
        label: "GitHub",
        authStrategies: [],
        resourceKinds: ["issue"],
        eventTypes: [{ id: "issue.updated", label: "Issue updated", resourceKinds: ["issue"] }],
        actions: [
          {
            id: "createIssue",
            operationId: "issue.create",
            label: "Create issue",
            handler: "createIssue",
            inputSchema: { type: "object" },
            risk: "write",
            idempotency: "supported",
          },
        ],
      },
    ],
    browserSiteProviders: [
      {
        id: "github-web",
        label: "GitHub Web",
        allowedDomains: ["github.com"],
        operations: [
          {
            id: "create-issue-web",
            operationId: "issue.create",
            label: "Create issue in browser",
            risk: "write",
          },
        ],
      },
    ],
    services: [
      {
        id: "github",
        label: "GitHub",
        fallbackPolicy: "confirm",
        providers: [
          {
            id: "api",
            kind: "integration",
            contributionId: "github",
            priority: 100,
            surfaces: ["chat", "workflow", "inbox"],
          },
          {
            id: "web",
            kind: "browser",
            contributionId: "github-web",
            priority: 10,
            surfaces: ["chat"],
          },
        ],
      },
    ],
  }
}

describe("external services plugin bridge", () => {
  it("projects integration and browser contributions into the capability catalog", () => {
    registerExternalServicesForPlugin("delivery", manifest())

    expect(listExternalServices("delivery")).toHaveLength(1)
    expect(listExternalCapabilities({ serviceId: "github" })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "api",
          capabilityId: "createIssue",
          operationId: "issue.create",
          kind: "action",
          risk: "write",
        }),
        expect.objectContaining({
          providerId: "web",
          capabilityId: "create-issue-web",
          operationId: "issue.create",
          kind: "action",
        }),
        expect.objectContaining({ providerId: "api", capabilityId: "resource:issue" }),
        expect.objectContaining({ providerId: "api", capabilityId: "event:issue.updated" }),
      ])
    )

    expect(unregisterExternalServicesForPlugin("delivery")).toBe(1)
    expect(listExternalCapabilities()).toEqual([])
  })

  it("fails closed and rolls back when a provider contribution is missing", () => {
    const invalid = manifest()
    invalid.services![0].providers[0].contributionId = "missing"

    expect(() => registerExternalServicesForPlugin("delivery", invalid)).toThrow(
      'references missing integration contribution "missing"'
    )
    expect(listExternalServices()).toEqual([])
  })

  it("keeps a service for each integration that the declared services do not offer", () => {
    const partial = manifest()
    const [github] = partial.integrations!
    // `figma` is also the id of a declared service, which offers something else.
    partial.integrations = [
      github,
      { ...github, id: "linear", label: "Linear" },
      { ...github, id: "figma", label: "Figma" },
    ]
    partial.services!.push({
      id: "figma",
      label: "Figma",
      fallbackPolicy: "never",
      providers: [
        {
          id: "web",
          kind: "browser",
          contributionId: "github-web",
          priority: 1,
          surfaces: ["chat"],
        },
      ],
    })
    registerExternalServicesForPlugin("delivery", partial)

    expect(
      listExternalServices("delivery")
        .map(({ definition }) => [
          definition.id,
          ...definition.providers.map((provider) => `${provider.kind}:${provider.contributionId}`),
        ])
        .sort()
    ).toEqual([
      ["figma", "browser:github-web"],
      ["figma-integration", "integration:figma"],
      ["github", "integration:github", "browser:github-web"],
      ["linear", "integration:linear"],
    ])
    expect(
      listExternalCapabilities({ serviceId: "linear" }).map((row) => row.capabilityId)
    ).toContain("createIssue")
  })

  it("creates a temporary service projection for legacy integration manifests", () => {
    const legacy = manifest()
    delete legacy.services
    registerExternalServicesForPlugin("delivery", legacy)

    expect(listExternalServices("delivery")).toEqual([
      expect.objectContaining({
        definition: expect.objectContaining({
          id: "github",
          providers: [expect.objectContaining({ id: "integration", kind: "integration" })],
        }),
      }),
    ])
  })
})

it("lists the operations a person reviewed of an API the plugin offers", async () => {
  registerExternalServicesForPlugin("delivery", manifest())
  const offering: PluginManifest = {
    ...manifest(),
    id: "tickets",
    integrations: [],
    browserSiteProviders: [],
    openApiProviders: [
      { id: "api", label: "Tickets", source: { type: "bundled", path: "openapi.json" } },
    ],
    services: [
      {
        id: "tickets",
        label: "Tickets",
        fallbackPolicy: "never",
        providers: [
          { id: "rest", kind: "openapi", contributionId: "api", priority: 1, surfaces: ["chat"] },
        ],
      },
    ],
  }
  mockProject.mockImplementation(async () => {
    // The service has to be there first, or its operations belong to nothing.
    expect(listExternalServices().some(({ pluginId }) => pluginId === "tickets")).toBe(true)
    return 1
  })
  registerExternalServicesForPlugin("tickets", offering)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(mockProject.mock.calls).toEqual([["tickets"]])
  // Before a review there is nothing to call.
  expect(listExternalCapabilities().some(({ pluginId }) => pluginId === "tickets")).toBe(false)
})
