/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { diagnoseWorkerDaemon, summarizeRuns } from "./daemon-diagnosis"
import { daemonPaths } from "./daemon-state"

const line = (at: number, instance: string, event: string, extra: object = {}) =>
  JSON.stringify({ at, instance, event, ...extra })
const phase = (at: number, instance: string, value: string) =>
  line(at, instance, "phase", { phase: value })

describe("summarizeRuns", () => {
  it("tells how long a run took to be useful, why it lost its Host, and how it ended", () => {
    const [run] = summarizeRuns([
      line(1_000, "a", "started", { version: "1.0.0", mode: "service" }),
      phase(1_100, "a", "connecting"),
      phase(4_000, "a", "ready"),
      line(9_000, "a", "fault", { message: "connection closed (1006)" }),
      phase(9_001, "a", "reconnecting"),
      phase(9_500, "a", "connecting"),
      line(9_600, "a", "fault", { message: "fetch failed" }),
      phase(9_601, "a", "reconnecting"),
      phase(12_000, "a", "ready"),
      line(20_000, "a", "version_restart", { to: "1.1.0" }),
      line(20_100, "a", "exited", { reason: "version_restart" }),
    ])
    expect(run).toEqual({
      instanceId: "a",
      startedAt: 1_000,
      version: "1.0.0",
      mode: "service",
      readyAfterMs: 3_000,
      // One outage however often it retried, named after what began it.
      outages: [{ from: 9_001, to: 12_000, cause: "connection closed (1006)" }],
      outageCount: 1,
      updatedTo: "1.1.0",
      exit: { reason: "version_restart", endedAt: 20_100 },
    })
  })

  it("does not call the time before the first ready an outage", () => {
    const [run] = summarizeRuns([
      line(0, "a", "started"),
      line(10, "a", "fault", { message: "fetch failed" }),
      phase(11, "a", "reconnecting"),
      phase(5_000, "a", "ready"),
    ])
    expect(run).toMatchObject({ readyAfterMs: 5_000, outageCount: 0, outages: [] })
  })

  it("keeps runs apart and skips lines that are not events", () => {
    const runs = summarizeRuns([
      line(0, "a", "started"),
      "not json",
      '{"level":"info","message":"cognia-agent rpc v2 ready"}',
      line(1, "b", "started"),
      line(2, "a", "exited", { reason: "failed", message: "revoked" }),
    ])
    expect(runs.map((run) => run.instanceId)).toEqual(["a", "b"])
    expect(runs[0]!.exit).toEqual({ reason: "failed", error: "revoked", endedAt: 2 })
    expect(runs[1]!.exit).toBeUndefined()
  })

  it("counts every outage but keeps only the latest", () => {
    const lines = [line(0, "a", "started"), phase(1, "a", "ready")]
    for (let index = 1; index <= 60; index += 1) {
      lines.push(phase(index * 10, "a", "reconnecting"), phase(index * 10 + 5, "a", "ready"))
    }
    const [run] = summarizeRuns(lines)
    expect(run!.outageCount).toBe(60)
    expect(run!.outages).toHaveLength(50)
    expect(run!.outages.at(-1)).toMatchObject({ from: 600, to: 605 })
  })
})

describe("diagnoseWorkerDaemon", () => {
  it("reads across a log rotation, latest first, and names a run that died silently", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-worker-diagnosis-"))
    try {
      const { logFile } = daemonPaths(home, "default")
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.writeFileSync(`${logFile}.1`, `${line(0, "a", "started")}\n`)
      fs.writeFileSync(
        logFile,
        `${line(5, "b", "started")}\n${line(9, "b", "exited", { reason: "stopped" })}\n`
      )
      const { status, runs } = diagnoseWorkerDaemon({
        home,
        profile: "default",
        scriptPath: "/opt/cognia-agent.mjs",
      })
      expect(status.running).toBe(false)
      expect(runs.map((run) => [run.instanceId, run.exit?.reason])).toEqual([
        ["b", "stopped"],
        ["a", "crashed"],
      ])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})
