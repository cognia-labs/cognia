/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { installBot } from "@/lib/db/bot-installations"
import { listBotDeliveries } from "@/lib/db/bot-event-deliveries"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { dispatchHostEventToBot } from "./host-event"

const NOW = 1_700_000_000_000
const TYPE = "acme.delivery-decision.settled"

async function seed(types: string[] = [TYPE]) {
  registerBot(
    "deliver",
    {
      id: "acme:deliver",
      definition: {
        id: "deliver",
        name: "Deliverer",
        version: "1.0.0",
        executor: "handler",
        triggers: [{ id: "decided", kind: "event", source: "bot", types }],
      } as PluginBotDef,
      handler: jest.fn(),
    },
    { pluginId: "acme" }
  )
  return installBot({
    id: "boti_1",
    definitionId: "acme:deliver",
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "account" },
    now: NOW,
  })
}

const input = (over: Partial<Parameters<typeof dispatchHostEventToBot>[0]> = {}) => ({
  installationId: "boti_1",
  type: TYPE,
  correlationKey: "decision:d1",
  sourceRecordId: "delivery-decision:d1:settled",
  payload: { interruptId: "d1", outcome: "approve" },
  ...over,
})

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  await getDb().botInstallations.clear()
  await getDb().botEventDeliveries.clear()
}, 15_000)

describe("dispatchHostEventToBot (ADR-0264 §4)", () => {
  it("delivers to the one installation, correlated to its wait key, as a person's act", async () => {
    await seed()
    expect(await dispatchHostEventToBot(input())).toEqual({ delivered: true })
    const [row] = await listBotDeliveries({ installationId: "boti_1" })
    expect(row?.correlation).toBe("boti_1::decision:d1")
    expect(row?.envelope).toMatchObject({
      source: "bot",
      type: TYPE,
      payload: { interruptId: "d1", outcome: "approve" },
      provenance: { selfProduced: false, depth: 0 },
    })
  })

  it("is the same event on a redelivery", async () => {
    await seed()
    await dispatchHostEventToBot(input())
    await dispatchHostEventToBot(input())
    expect(await listBotDeliveries({ installationId: "boti_1" })).toHaveLength(1)
  })

  it("refuses a type outside the installation's plugin namespace", async () => {
    await seed()
    await expect(dispatchHostEventToBot(input({ type: "run.completed" }))).rejects.toThrow(
      /namespaced/
    )
    await expect(dispatchHostEventToBot(input({ type: "other.decided" }))).rejects.toThrow(
      /namespaced/
    )
  })

  it("delivers nothing to a missing, disabled or untriggered installation", async () => {
    expect(await dispatchHostEventToBot(input())).toEqual({ delivered: false })
    await seed(["acme.something-else"])
    expect(await dispatchHostEventToBot(input())).toEqual({ delivered: false })
    await getDb().botInstallations.update("boti_1", { status: "disabled" })
    expect(await dispatchHostEventToBot(input())).toEqual({ delivered: false })
  })
})
