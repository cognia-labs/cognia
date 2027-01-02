import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"
import type { PairRelay } from "@/lib/qr/pair-payload"
import { createRelayPairFetcher } from "@/lib/tauri/relay-pair-fetch"

async function run() {
  const relay: PairRelay = JSON.parse(readFileSync(0, "utf8"))
  assert(/^ws:\/\/127\.0\.0\.1:\d+\/signaling$/.test(relay.url))
  const session = await createRelayPairFetcher(relay)
  async function exchange(path: string, expected: string) {
    const response = await session.fetcher("https://pair.test/api/auth/" + path, {
      method: "POST",
      timeoutMs: 12_000,
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    assert(body === expected, "pairing reply differs for " + path)
  }
  try {
    await exchange("config", "x".repeat(224 * 1024))
    await exchange("device/register", "registered")
    await wait(5200)
    await exchange("device/challenge", "challenge")
    await exchange("token", "issued")
  } finally {
    session.close()
  }
}

run().catch((error: unknown) => {
  console.error("Pairing smoke failed", error instanceof Error ? error.message : "unknown failure")
  process.exitCode = 1
})
