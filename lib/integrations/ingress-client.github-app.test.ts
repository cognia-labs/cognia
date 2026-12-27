/** @jest-environment jsdom */

// Two installations of one GitHub App behind its one webhook, from the
// listener's queue to what each account is told.
import type { IntegrationEventEnvelope } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import {
  createIntegrationAccount,
  createIntegrationSubscription,
  getIntegrationAccount,
  listIntegrationSubscriptions,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { transport } from "@/lib/tauri"
import { drainIntegrationIngress } from "./ingress-client"
import { __resetIntegrationRegistryForTesting, registerIntegrationDefinitions } from "./registry"
import { subscriptionBlock } from "./subscription-state"

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  transport: { call: jest.fn(), subscribe: jest.fn(() => jest.fn()) },
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "tauri"),
}))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

let queue: Array<{ deliveryId: string; body: string; eventType: string }> = []
const settled: string[] = []

beforeEach(() => {
  queue = []
  settled.length = 0
  jest.mocked(transport.call).mockImplementation((async (
    command: string,
    args: { deliveryId: string }
  ) => {
    if (command === "integration_ingress_poll") {
      return queue.splice(0).map((delivery) => ({
        ...delivery,
        routeId: "route",
        headers: {},
        receivedAt: "2026-12-20T00:00:00.000Z",
        attempts: 0,
        claimToken: "claim",
        claimExpiresAt: Date.now() + 600_000,
      }))
    }
    settled.push(`${command.replace("integration_ingress_", "")} ${args.deliveryId}`)
    return true
  }) as never)
  registerIntegrationDefinitions({
    pluginId: "github-delivery",
    definitions: [
      {
        id: "github",
        label: "GitHub",
        authStrategies: [],
        resourceKinds: ["repository"],
        eventTypes: ["installation.suspend", "installation.deleted", "installation.unsuspend"].map(
          (id) => ({ id, label: id, resourceKinds: ["repository"] })
        ),
        actions: [],
        ingress: {
          normalizer: "normalize",
          verification: { type: "hmac-sha256", signatureHeader: "x" },
        } as never,
      },
    ],
    handlers: {},
    normalizers: {
      github: (delivery, context): IntegrationEventEnvelope => ({
        ...context,
        schemaVersion: 1,
        id: "event",
        deliveryId: delivery.deliveryId,
        eventType: delivery.eventType!,
        occurredAt: delivery.receivedAt,
        receivedAt: delivery.receivedAt,
        payload: JSON.parse(delivery.body) as Record<string, unknown>,
      }),
    },
  })
})
afterEach(() => __resetIntegrationRegistryForTesting())

async function installation(remoteAccountId: string) {
  const { id } = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-app",
    authSessionId: remoteAccountId,
    remoteAccountId,
    label: remoteAccountId,
  })
  await updateIntegrationAccount("github-delivery", id, {
    ingressEndpoint: {
      id: "endpoint",
      accountId: id,
      routeId: "route",
      secretHandle: "secret",
      enabled: true,
      createdAt: "x",
      updatedAt: "x",
    },
  })
  await createIntegrationSubscription("github-delivery", {
    integrationId: "github",
    accountId: id,
    eventTypes: ["installation.suspend"],
  })
  return async () => {
    const account = await getIntegrationAccount("github-delivery", id)
    const [subscription] = await listIntegrationSubscriptions("github-delivery", id)
    return [account?.health, subscriptionBlock(subscription, account)]
  }
}
const arrives = (deliveryId: string, eventType: string, id: number) =>
  queue.push({ deliveryId, eventType, body: JSON.stringify({ installation: { id } }) })

it("applies each event to the account whose installation it names, and to no other", async () => {
  const first = await installation("42")
  const second = await installation("43")

  arrives("d1", "installation.suspend", 43)
  arrives("d2", "installation.deleted", 1234)
  await drainIntegrationIngress()
  expect(await first()).toEqual(["unknown", undefined])
  expect(await second()).toEqual(["degraded", "installationSuspended"])

  arrives("d3", "installation.deleted", 42)
  arrives("d4", "installation.unsuspend", 43)
  await drainIntegrationIngress()
  expect(await first()).toEqual(["revoked", "installationRevoked"])
  expect(await second()).toEqual(["healthy", undefined])

  // The one about somebody else's installation is done with, and on record.
  expect(settled.sort()).toEqual(["ack d1", "ack d2", "ack d3", "ack d4"])
  expect(
    await getDb().integrationAudit.where("kind").equals("github.delivery.unclaimed").toArray()
  ).toEqual([
    expect.objectContaining({
      outcome: "skipped",
      detail: { installationId: "1234", deliveryId: "d2", event: "installation.deleted" },
    }),
  ])
})
