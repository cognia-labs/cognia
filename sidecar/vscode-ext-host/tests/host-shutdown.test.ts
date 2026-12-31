import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { startHost } from "./host-harness.ts"

// A relay that ignores the end of its input, as a real server may.
const STUBBORN = "setInterval(() => {}, 1000); process.on('SIGTERM', () => {})"

const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

for (const [reason, stop] of [
  ["asked over its input, as on Windows", (host: any) => host.notify("host:shutdown")],
  ["left by an app that crashed", (host: any) => host.closeInput()],
] as const) {
  test(`a host ${reason} ends its protocol processes and exits`, async () => {
    const host = startHost("acme.shutdown")
    try {
      const pidFile = join(tmpdir(), `cognia-host-shutdown-${process.pid}`)
      await host.request("protocol:start", {
        ownerId: "acme.shutdown",
        serverId: "stubborn",
        family: "dap",
        transport: "stdio",
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${STUBBORN}`,
        ],
      })
      const { readFileSync, rmSync } = await import("node:fs")
      let pid = 0
      while (!pid) {
        try {
          pid = Number(readFileSync(pidFile, "utf8"))
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      rmSync(pidFile)
      assert.equal(running(pid), true)
      const reported = host.notifications.find((n) => n.method === "host:processStarted")
      assert.deepEqual(reported?.params, { pid }, "the Rust host is told what it may have to end")

      const started = Date.now()
      stop(host)
      assert.equal(await host.exited, 0)
      assert.ok(Date.now() - started < 4_000, "within the time the Rust host waits")
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(running(pid), false)
    } finally {
      host.stop()
    }
  })
}
