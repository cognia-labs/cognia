import assert from "node:assert/strict"
import test from "node:test"
import { stopWindowsProcessTree } from "./windows-process-tree.mjs"

test("Windows cleanup awaits one hidden, bounded taskkill of the owned tree", async (t) => {
  const pid = process.pid + 1
  let done = false
  const execute = t.mock.fn(async () => {
    await new Promise((resolve) => setImmediate(resolve))
    done = true
  })
  await stopWindowsProcessTree(pid, execute)
  assert.equal(done, true)
  assert.deepEqual(
    execute.mock.calls.map((call) => call.arguments),
    [
      [
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000, killSignal: "SIGKILL" },
      ],
    ]
  )
})

test("Windows cleanup surfaces missing and stalled taskkill and rejects unsafe targets", async () => {
  for (const code of ["ENOENT", "ETIMEDOUT"]) {
    const cause = Object.assign(new Error(code), { code })
    await assert.rejects(
      stopWindowsProcessTree(process.pid + 1, async () => {
        throw cause
      }),
      { code: "windows_tree_unconfirmed", cause }
    )
  }
  for (const pid of [0, 1, -2, process.pid, undefined]) {
    await assert.rejects(stopWindowsProcessTree(pid, assert.fail), RangeError)
  }
})
