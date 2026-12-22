/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import {
  acknowledgeRuns,
  readRunAcknowledgements,
  RUN_ACKNOWLEDGEMENT_RETENTION_MS,
  runWorkKey,
  startRunAcknowledgements,
} from "./run-acknowledgements"
import { getDb } from "./schema"

beforeEach(async () => {
  await getDb().runAcknowledgements.clear()
})

it("starts tracking once and keeps the first moment", async () => {
  expect((await readRunAcknowledgements()).trackingSince).toBeNull()
  await startRunAcknowledgements(100)
  await startRunAcknowledgements(200)
  expect((await readRunAcknowledgements()).trackingSince).toBe(100)
})

it("records when each key was last seen", async () => {
  const key = runWorkKey("workflow", "r1")
  expect(key).toBe("workflow:r1")
  await acknowledgeRuns([key], 10)
  await acknowledgeRuns([key, "external:codex:s"], 20)
  const { at } = await readRunAcknowledgements()
  expect([...at]).toEqual([
    ["external:codex:s", 20],
    ["workflow:r1", 20],
  ])
})

it("writes nothing for no keys", async () => {
  await acknowledgeRuns([], 10)
  expect(await getDb().runAcknowledgements.count()).toBe(0)
})

it("drops acknowledgements past their retention but never the tracking row", async () => {
  const now = RUN_ACKNOWLEDGEMENT_RETENTION_MS + 1_000
  await startRunAcknowledgements(1)
  await acknowledgeRuns(["workflow:old"], 999)
  await acknowledgeRuns(["workflow:kept"], 1_000)
  await acknowledgeRuns(["workflow:new"], now)
  const { trackingSince, at } = await readRunAcknowledgements()
  expect(trackingSince).toBe(1)
  expect([...at.keys()]).toEqual(["workflow:kept", "workflow:new"])
})
