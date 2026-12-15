/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

import type { Transport } from "@/lib/tauri/transport-types"

import { RETRIEVAL_CONTENT_PROTOCOL_VERSION } from "./base"
import { syncTerminalHistory } from "./terminal-history"

function makeTransport(): Transport {
  return {
    call: jest.fn(async () => ({
      rows: [],
      deleted_ids: [],
      next_since: 42,
    })) as unknown as Transport["call"],
    subscribe: jest.fn(() => () => {}) as unknown as Transport["subscribe"],
  }
}

describe("syncTerminalHistory", () => {
  it("calls sync_pull with table=terminalHistory and advances the cursor", async () => {
    const tx = makeTransport()
    const out = await syncTerminalHistory(tx, { since: 0 })

    expect(tx.call).toHaveBeenCalledWith("sync_pull", {
      table: "terminalHistory",
      since: 0,
      content_protocol_version: RETRIEVAL_CONTENT_PROTOCOL_VERSION,
    })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.result.table).toBe("terminalHistory")
    expect(out.result.nextSince).toBe(42)
  })
})

it("expires history that aged off the desktop on repeated pulls", async () => {
  const { getDb } = await import("@/lib/db/schema")
  const table = getDb().terminalHistory
  await table.clear()
  const tx = makeTransport()
  const rows = Array.from({ length: 5002 }, (_, i) => ({
    id: String(i),
    ts: i + 1,
    command: "h" + i,
    projectId: "",
    uses: 1,
    sessionId: "test",
    shell: "zsh",
    cwd: null,
    exitCode: 0,
  }))
  await table.bulkPut(rows.slice(0, 5000))
  for (const index of [5000, 5001]) {
    jest
      .mocked(tx.call)
      .mockResolvedValueOnce({ rows: [rows[index]], deleted_ids: [], next_since: index + 1 })
    expect((await syncTerminalHistory(tx, { since: index })).ok).toBe(true)
    expect(await table.count()).toBe(5000)
    expect(await table.get(String(index - 5000))).toBeUndefined()
  }
}, 30000)
