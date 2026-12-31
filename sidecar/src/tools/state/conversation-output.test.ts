import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { createPatch } from "diff"

import { asCallable } from "../../../test-support/tool-result.ts"
import {
  createApplyPatchTool,
  listPartialPatchRecoveries,
} from "../builtin/core-files/apply-patch.ts"
import { ABANDONED_AFTER_MS } from "../../platform/fs/temp-dirs.ts"
import { DEFAULT_MAX_SESSION_SPILL_FILES } from "./bash-spill.ts"
import {
  CLOSED_OUTPUT_KEPT_MS,
  closeConversationOutput,
  openConversationOutput,
} from "./conversation-output.ts"
import { createToolSessionContext } from "../session.ts"
import { createReadTracker } from "./read-tracker.ts"

async function write(output: ReturnType<typeof openConversationOutput>, text = "output\n") {
  const spilled = await output.spills.writeSpillText(text)
  assert.ok(spilled)
  return spilled.path
}

/** Deleting is asynchronous and starts from a timer that nobody awaits. */
async function gone(...files: string[]) {
  const deadline = performance.now() + 5_000
  while (files.some((file) => existsSync(file)) && performance.now() < deadline)
    await new Promise<void>((resolve) => setImmediate(resolve))
  return files.every((file) => !existsSync(file))
}

/** Leave a patch halfway for conversation `id`, so that it has a recovery snapshot. */
async function leavePatchHalfway(t: TestContext, id: string) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "conversation-output-"))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  const readTracker = createReadTracker()
  for (const name of ["a.txt", "b.txt"]) {
    await fsp.writeFile(path.join(dir, name), "before\n")
    readTracker.record(path.join(dir, name), await fsp.stat(path.join(dir, name)))
  }
  const writeFile = fsp.writeFile.bind(fsp)
  const failing = t.mock.method(
    fsp,
    "writeFile",
    async (...args: Parameters<typeof fsp.writeFile>) => {
      if (String(args[0]).endsWith("b.txt")) throw new Error("ENOSPC")
      return writeFile(...args)
    }
  )
  const tool = asCallable(
    createApplyPatchTool({
      cwd: dir,
      readTracker,
      sessionId: `runtime-of-${id}`,
      delivery: { sessionId: id },
    })
  )
  const patch = ["a.txt", "b.txt"].map((name) => createPatch(name, "before\n", "after\n"))
  await tool.handler({ patch: patch.join("\n") }, {})
  failing.mock.restore()
  assert.equal(listPartialPatchRecoveries(id).length, 1)
}

test("a later runtime of the conversation reads earlier output, another conversation does not", async () => {
  const first = openConversationOutput("chat")
  const file = await write(first)
  first.release()
  first.release()

  const next = openConversationOutput("chat")
  const other = openConversationOutput("other-chat")
  assert.equal(next.spills.ownsPath(file), true)
  assert.equal(other.spills.ownsPath(file), false)
  assert.notEqual(next.spills.sessionDir, first.spills.sessionDir)
  assert.equal(await fsp.readFile(file, "utf-8"), "output\n")
  await Promise.all([next.dispose(), other.dispose()])
  assert.equal(existsSync(file), false, "the last runtime ended the conversation")
})

test("a closed conversation loses its files, its index and its patch snapshots", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const output = openConversationOutput("closing")
  const file = await write(output)
  await leavePatchHalfway(t, "closing")

  // The Host closes while the runtime still runs, and the runtime ends after it.
  closeConversationOutput("closing")
  output.release()
  t.mock.timers.tick(CLOSED_OUTPUT_KEPT_MS - 1)
  assert.equal(existsSync(file), true)
  t.mock.timers.tick(1)
  assert.equal(await gone(path.dirname(file)), true)
  assert.deepEqual(output.spills.listFiles(), [])
  assert.deepEqual(listPartialPatchRecoveries("closing"), [])

  closeConversationOutput("closing")
  closeConversationOutput("never-opened")
})

test("a close followed by another turn only replaced the runtime", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const first = openConversationOutput("switched")
  const file = await write(first)
  first.release()
  await leavePatchHalfway(t, "switched")
  closeConversationOutput("switched")
  t.mock.timers.tick(CLOSED_OUTPUT_KEPT_MS / 2)

  const next = openConversationOutput("switched")
  t.mock.timers.tick(2 * CLOSED_OUTPUT_KEPT_MS)
  assert.equal(next.spills.ownsPath(file), true)
  assert.equal(existsSync(file), true)
  assert.equal(listPartialPatchRecoveries("switched").length, 1)

  closeConversationOutput("switched")
  next.release()
  t.mock.timers.tick(CLOSED_OUTPUT_KEPT_MS)
  assert.equal(await gone(file), true)
  assert.deepEqual(listPartialPatchRecoveries("switched"), [])
})

test("an idle conversation keeps its output for a day after its last runtime", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const first = openConversationOutput("idle")
  const second = openConversationOutput("idle")
  const file = await write(first)
  first.release()
  t.mock.timers.tick(3 * ABANDONED_AFTER_MS)
  assert.equal(existsSync(file), true, "the second runtime still runs")
  second.release()
  t.mock.timers.tick(ABANDONED_AFTER_MS - 1)
  assert.equal(existsSync(file), true)
  t.mock.timers.tick(1)
  assert.equal(await gone(file), true)
})

test("many turns together keep no more than one store may hold", async () => {
  const files: string[] = []
  for (let turn = 0; turn < 3; turn++) {
    const output = openConversationOutput("many-turns")
    for (let i = 0; i < DEFAULT_MAX_SESSION_SPILL_FILES / 2; i++) files.push(await write(output))
    output.release()
  }
  assert.equal(await gone(...files.slice(0, DEFAULT_MAX_SESSION_SPILL_FILES / 2)), true)
  assert.equal(files.filter((file) => existsSync(file)).length, DEFAULT_MAX_SESSION_SPILL_FILES)
  await openConversationOutput("many-turns").dispose()
  assert.deepEqual(
    files.filter((file) => existsSync(file)),
    []
  )
})

test("a command that outlives its runtime's disposal leaves nothing behind", async () => {
  const output = openConversationOutput("outlived")
  const writer = output.spills.createSpillWriter()
  writer.write("half")
  await output.dispose()
  assert.equal((await writer.finish()).ok, false)
  assert.equal(await output.spills.writeSpillText("late"), null)
  assert.equal(existsSync(output.spills.sessionDir), false)
})

test("a tool session that ends its conversation takes the output with it", async () => {
  const lease = createToolSessionContext({ sessionId: "lease", sendOptions: {} })
  const spilled = await lease.toolContext().bashSpillStore.writeSpillText("output\n")
  assert.ok(spilled)
  await lease.dispose()
  assert.equal(existsSync(path.dirname(spilled.path)), false)
})
