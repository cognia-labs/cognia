/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { asyncHookTimeoutMs, hookTimeoutMs, runCommandDetached, runCommandHandler } from "./command"
import { parseZeroExitOutput } from "./decision"
import { hookMatchTarget } from "./events"

// `hooks/runner-conformance.json` is read by this suite and by the Rust
// runner's (crates/cognia-hooks), so where a hook runs, for how long, and what
// a deadline ends cannot drift between them (ADR-0040, F10, F23).
const TABLE = path.join(__dirname, "..", "..", "..", "hooks", "runner-conformance.json")

interface Table {
  permissionOutputs: { output: Record<string, unknown>; block: string | null }[]
  matchTargets: { event: string; input: Record<string, unknown>; target: string | null }[]
  timeouts: { name: string; async: boolean; configured: number | null; ms: number }[]
  cwd: { dirWithSpaces: string; command: { posix: string; windows: string }; missingFails: string }
  deadline: {
    timeoutSecs: number
    childDelayMs: number
    settleMs: number
    command: { posix: string; windows: string }
  }
}

const table = JSON.parse(readFileSync(TABLE, "utf8")) as Table
const windows = process.platform === "win32"
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

it.each(table.permissionOutputs)("reads permission output $output", ({ output, block }) => {
  expect(parseZeroExitOutput(JSON.stringify(output)).block ?? null).toBe(block)
})

describe("runner conformance: match targets", () => {
  it.each(table.matchTargets.map((c) => [c.event, c.input, c.target] as const))(
    "%s %j reads %p",
    (event, input, target) => {
      expect(hookMatchTarget(event, input)).toBe(target)
    }
  )
})

describe("runner conformance: timeouts", () => {
  it.each(table.timeouts.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const configured = c.configured ?? undefined
    expect(c.async ? asyncHookTimeoutMs(configured) : hookTimeoutMs(configured)).toBe(c.ms)
  })
})

describe("runner conformance: working directory", () => {
  let root: string
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "hooks-runner-"))
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it("runs a command in the session's directory, spaces and all", async () => {
    const dir = path.join(root, table.cwd.dirWithSpaces)
    mkdirSync(dir)
    const out = await runCommandHandler(
      windows ? table.cwd.command.windows : table.cwd.command.posix,
      {
        payloadJson: "{}",
        cwd: dir,
      }
    )
    expect(out.additionalContext?.trim()).toBe(realpathSync(dir))
  })

  it("does not start a command whose directory no longer exists", async () => {
    const out = await runCommandHandler("echo hi", {
      payloadJson: "{}",
      cwd: path.join(root, "gone"),
    })
    expect(out.failure).toBe(table.cwd.missingFails)
  })
})

describe("runner conformance: a deadline ends what the command started", () => {
  const { deadline } = table
  let root: string
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "hooks-deadline-"))
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const commandFor = (marker: string) =>
    (windows ? deadline.command.windows : deadline.command.posix).replaceAll("{marker}", marker)

  it("on a timeout", async () => {
    const marker = path.join(root, "timeout.txt")
    const out = await runCommandHandler(commandFor(marker), {
      payloadJson: "{}",
      timeout: deadline.timeoutSecs,
    })
    expect(out.failure).toBe("timeout")
    await sleep(deadline.settleMs)
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it("on a cancellation", async () => {
    const marker = path.join(root, "cancel.txt")
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const out = await runCommandHandler(commandFor(marker), {
      payloadJson: "{}",
      signal: controller.signal,
    })
    expect(out.failure).toBe("aborted")
    await sleep(deadline.settleMs)
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  it("on an async command's own deadline, reported as a timeout", async () => {
    const marker = path.join(root, "async.txt")
    const failures: string[] = []
    let settled!: () => void
    const done = new Promise<void>((resolve) => (settled = resolve))
    expect(
      runCommandDetached(commandFor(marker), {
        payloadJson: "{}",
        timeout: deadline.timeoutSecs,
        onFailure: (message) => failures.push(message),
        onSettled: settled,
      })
    ).toEqual({})
    await done
    expect(failures).toEqual([`async hook did not finish within ${deadline.timeoutSecs * 1000} ms`])
    await sleep(deadline.settleMs)
    expect(existsSync(marker)).toBe(false)
  }, 15_000)
})
