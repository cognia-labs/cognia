/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import { enqueueBotDelivery } from "@/lib/db/bot-event-deliveries"
import { installBot } from "@/lib/db/bot-installations"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { loadBotRows } from "./load-bot-rows"

const NOW = 1_700_000_000_000

async function install(id: string, definition: Partial<PluginBotDef> = {}, overrides = {}) {
  registerBot(
    id,
    {
      id: `acme:${id}`,
      definition: {
        id,
        name: id,
        version: "1.0.0",
        executor: "handler",
        triggers: [{ id: "run", kind: "manual" }],
        ...definition,
      } as PluginBotDef,
      handler: jest.fn(),
    },
    { pluginId: "acme" }
  )
  return installBot({
    id,
    definitionId: `acme:${id}`,
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    now: NOW,
    ...overrides,
  })
}

async function deadLetters(installationId: string, count: number) {
  const template = await enqueueBotDelivery({
    envelope: buildBotEventEnvelope({
      source: "integration",
      sourceRecordId: "template",
      type: "push",
      installationId,
      triggerId: "run",
      occurredAt: NOW,
      payload: {},
    }),
  })
  await getDb().botEventDeliveries.delete(template.id)
  await getDb().botEventDeliveries.bulkAdd(
    Array.from({ length: count }, (_, index) => ({
      ...template,
      id: `${installationId}-${index}`,
      dedupKey: `${installationId}-${index}`,
      status: "deadletter" as const,
      receivedAt: NOW + index,
    }))
  )
}

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  const db = getDb()
  await Promise.all([
    db.botInstallations.clear(),
    db.botEventDeliveries.clear(),
    db.adapterInstances.clear(),
  ])
}, 15_000)

it("counts each installation's dead letters exactly, however many another has", async () => {
  await install("quiet")
  await install("noisy")
  await deadLetters("quiet", 2)
  // Newer than the quiet one's, and more than one read of the newest would hold.
  await deadLetters("noisy", 501)

  const counts = Object.fromEntries((await loadBotRows()).map((row) => [row.id, row.deadLetters]))

  expect(counts).toEqual({ quiet: 2, noisy: 501 })
})

it("keeps an installation whose definition is gone, and leaves out a mirrored one", async () => {
  await install("orphan")
  await install("mirrored")
  await getDb().botInstallations.update("mirrored", { syncedFromHost: true })
  __resetBotsForTesting()

  expect(await loadBotRows()).toMatchObject([{ id: "orphan", orphaned: true }])
})

it("tells a chat slot from an account slot by the connectors that exist here", async () => {
  await getDb().adapterInstances.put({ id: "adp", type: "acme-chat", displayName: "Chat" } as never)
  await install("asks", {
    triggers: [{ id: "ask", kind: "interaction" }],
    requires: {
      credentials: [
        { id: "chat", label: "Chat", integration: "acme-chat", optional: true },
        { id: "repo", label: "Repository", integration: "acme:github", optional: true },
      ],
    },
  })

  const [row] = await loadBotRows()

  expect(row.triggers[0]).toMatchObject({ inputSlots: ["chat"], inputProblem: "unbound" })
})
