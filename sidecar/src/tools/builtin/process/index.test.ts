import { test } from "node:test"
import assert from "node:assert/strict"

import { processTools, PROCESS_TOOL_NAMES, __testExports } from "./index.ts"

test("processTools registration order is byte-stable", () => {
  assert.deepEqual(
    processTools.map((t) => t.name),
    [...PROCESS_TOOL_NAMES]
  )
})

test("processTools exposes all 9 process tools", () => {
  assert.equal(processTools.length, 9)
})

test("__testExports exposes every handler + helper", () => {
  for (const key of [
    "execListProcesses",
    "execGetProcess",
    "execSearchProcesses",
    "execTopMemoryProcesses",
    "execCheckProgramAllowed",
    "execGetProcessManagerStatus",
    "execGetTrackedProcesses",
    "execStartProcess",
    "execTerminateProcess",
    "parsePosixPs",
    "parseWindowsCsv",
    "parseCsvRow",
    "isProgramAllowed",
    "formatProcess",
    "pickField",
    "compareBy",
  ]) {
    assert.equal(
      typeof __testExports[key as keyof typeof __testExports],
      "function",
      `missing ${key}`
    )
  }
})

test("tracked processes reflect the current supervisor only, including natural and explicit exits", async () => {
  const { createProcessTools } = await import("./index.ts")
  const { findTool, firstJson } = await import("../../../../test-support/tool-result.ts")
  const { createHostBgShellRegistry } = await import("../../state/host-background-shells.ts")
  let running = true
  const create = (sessionId: string) =>
    createProcessTools({
      cwd: process.cwd(),
      bgShells: createHostBgShellRegistry({
        sessionId,
        hostRpc: {
          async call(method) {
            if (method === "jobs.spawn") return { id: "job", pid: 23456 }
            if (method === "jobs.killByPid") {
              running = false
              return { matched: true, job: { id: "job" } }
            }
            if (method === "jobs.list")
              return {
                jobs:
                  sessionId === "a"
                    ? [{ id: "job", pid: 23456, status: running ? "running" : "exited" }]
                    : [],
              }
            throw new Error(method)
          },
        },
      }),
    })
  const a = create("a"),
    b = create("b")
  const tracked = async (defs: typeof a) =>
    firstJson<{ trackedPids: number[] }>(
      await findTool(defs, "get_tracked_processes").handler({ includeDetails: false })
    ).trackedPids
  await findTool(a, "start_process").handler({
    program: "node",
    args: ["--version"],
    detached: true,
    timeoutSecs: 1,
  })
  assert.deepEqual(await tracked(a), [23456])
  assert.deepEqual(await tracked(b), [])
  running = false
  assert.deepEqual(await tracked(a), [])
  running = true
  await findTool(a, "terminate_process").handler({ pid: 23456 })
  assert.deepEqual(await tracked(a), [])
})
