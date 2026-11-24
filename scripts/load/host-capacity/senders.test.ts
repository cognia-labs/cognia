import assert from "node:assert/strict"
import test from "node:test"

import type { HostChatTurnWorkload } from "../lib/scenario.ts"
import { createSenderPicker, expandSenders } from "./senders.ts"

const workload = (senders: HostChatTurnWorkload["senders"]): HostChatTurnWorkload => ({
  kind: "host-chat-turn",
  mode: "persons",
  conversation: "per-turn",
  promptBytes: 64,
  model: { provider: "openai", model: "stub" },
  senders,
})

test("groups expand into numbered senders in the scenario's order", () => {
  const senders = expandSenders(
    workload([
      { group: "heavy", count: 1, weight: 10 },
      { group: "light", count: 2, weight: 1 },
    ])
  )
  assert.deepEqual(
    senders.map((sender) => [sender.name, sender.group, sender.weight, sender.index]),
    [
      ["heavy-1", "heavy", 10, 0],
      ["light-1", "light", 1, 1],
      ["light-2", "light", 1, 2],
    ]
  )
})

test("arrivals go to senders by weight, the same way for one seed, in any order", () => {
  const senders = expandSenders(
    workload([
      { group: "heavy", count: 1, weight: 10 },
      { group: "light", count: 8, weight: 1 },
    ])
  )
  const pick = createSenderPicker(senders, 23)
  const forward = Array.from({ length: 18_000 }, (_, index) => pick(index).name)
  const again = createSenderPicker(senders, 23)
  const backward = Array.from(
    { length: 18_000 },
    (_, index) => again(17_999 - index).name
  ).reverse()
  assert.deepEqual(forward, backward)
  const heavy = forward.filter((name) => name === "heavy-1").length / forward.length
  // 10 of 18 weight units.
  assert.ok(Math.abs(heavy - 10 / 18) < 0.02, `heavy share ${heavy}`)
  for (let n = 1; n <= 8; n += 1) {
    const share = forward.filter((name) => name === `light-${n}`).length / forward.length
    assert.ok(Math.abs(share - 1 / 18) < 0.01, `light-${n} share ${share}`)
  }
  const other = createSenderPicker(senders, 24)
  assert.notDeepEqual(
    forward.slice(0, 50),
    Array.from({ length: 50 }, (_, index) => other(index).name)
  )
  assert.throws(() => createSenderPicker([], 1), /at least one sender/)
})
