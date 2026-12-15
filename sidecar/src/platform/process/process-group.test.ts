import { ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { test } from "node:test"
import assert from "node:assert/strict"
import { trackChildProcessGroup } from "./process-group.ts"

test("group tracking without a spawned leader cannot authorize a signal", () => {
  const child = new ChildProcess()
  const group = trackChildProcessGroup(child, true)
  assert.equal(group.signal("SIGTERM"), false)
  assert.equal(group.retire(), false)
})

test(
  "tracking a completed leader retires its process group",
  { skip: process.platform === "win32" },
  async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      detached: true,
      stdio: "ignore",
    })
    const group = trackChildProcessGroup(child)
    await once(child, "close")
    assert.equal(group.isLive(), false)
    assert.equal(group.retire(), true)
    assert.equal(group.signal("SIGTERM"), false)
  }
)
