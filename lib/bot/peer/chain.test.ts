/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"

import { peerChainRefusal, readPeerChain } from "./chain"

async function run(id: string, kind: string, sourceId: string, parentRunId?: string) {
  await getDb().executionRuns.put({ id, kind, sourceId, parentRunId } as never)
}

beforeEach(async () => {
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([
    db.executionRuns.clear(),
    db.agentTeamRuns.clear(),
    db.botEventDeliveries.clear(),
    db.peerMessages.clear(),
  ])
  // A Squad run a Bot started, with a teammate's turn inside it.
  await run("bot-run", "bot", "a")
  await run("execution:team:r1", "team", "r1", "bot-run")
  await getDb().agentTeamRuns.put({ id: "r1", teamId: "s1" } as never)
  await run("turn", "agent-turn", "session", "execution:team:r1")
})

it("names the nearest party as the sender and keeps every one above it", async () => {
  expect(await readPeerChain("turn")).toEqual({
    sender: { key: "squad:s1", runId: "execution:team:r1" },
    parties: ["bot:a", "squad:s1"],
    depth: 1,
  })
})

it("has no sender outside a Bot's or Squad's run", async () => {
  await run("chat", "agent-turn", "session")
  expect(await readPeerChain("chat")).toEqual({ parties: [], depth: 1 })
  expect(await readPeerChain("missing")).toEqual({ parties: [], depth: 1 })
})

it("carries on the exchange that started the run", async () => {
  await getDb().peerMessages.put({
    id: "m1",
    chainId: "m0",
    chain: ["bot:z", "squad:y"],
    depth: 2,
  } as never)
  await run("commitment", "delegation", "peer:m1")
  await getDb().executionRuns.update("bot-run", { parentRunId: "commitment" })
  const chain = await readPeerChain("turn")
  expect(chain).toMatchObject({
    chainId: "m0",
    parties: ["bot:z", "squad:y", "bot:a", "squad:s1"],
    depth: 3,
  })
  expect(peerChainRefusal(chain, "bot:z")).toBe("loop")
  expect(peerChainRefusal(chain, "bot:new")).toBe("too_deep")
})

it("counts the events that led to a Bot's run", async () => {
  await getDb().botEventDeliveries.put({
    id: "d1",
    dedupKey: "d1",
    runId: "bot-run",
    envelope: { provenance: { selfProduced: true, depth: 1 } },
  } as never)
  const chain = await readPeerChain("turn")
  expect(chain.depth).toBe(2)
  expect(peerChainRefusal(chain, "bot:new")).toBeUndefined()
})

it("stops at an ancestry that runs in a circle", async () => {
  await getDb().executionRuns.update("bot-run", { parentRunId: "turn" })
  expect((await readPeerChain("turn")).parties).toEqual(["bot:a", "squad:s1"])
})
