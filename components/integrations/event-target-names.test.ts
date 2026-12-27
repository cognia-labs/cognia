/** @jest-environment jsdom */

import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { loadEventTargetNames } from "./event-target-names"

jest.mock("@/lib/bot/installed-bot", () => ({
  resolveInstalledBot: async ({ definitionId }: { definitionId: string }) =>
    definitionId === "acme:triage" ? { definition: { name: "Triage bot" } } : null,
}))

describe("loadEventTargetNames", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(() => restoreDb())

  it("names workflows and Bots, and falls back to the definition of a Bot not loaded here", async () => {
    await getDb().workflows.add({ id: "wf", name: "Triage" } as never)
    await getDb().botInstallations.bulkAdd([
      { id: "bot", definitionId: "acme:triage" },
      { id: "bot-off", definitionId: "acme:switched-off" },
    ] as never)
    const names = await loadEventTargetNames({
      workflows: ["wf", "wf", "wf-removed"],
      bots: ["bot", "bot-off", "bot-removed"],
    })
    expect(Object.fromEntries(names)).toEqual({
      wf: "Triage",
      bot: "Triage bot",
      "bot-off": "acme:switched-off",
    })
  })
})
