import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import fs from "node:fs/promises"
import path from "node:path"
import { createVerificationBudget } from "../../../shared/verification-budget.ts"
import type { ToolResult } from "../../kernel/result.ts"
import { createBashSpillStore } from "../../state/bash-spill.ts"
import { createReadTool } from "./read.ts"
import {
  createVerificationBatchTool,
  PASSED_PREVIEW_MAX_CHARS,
  FAILED_PREVIEW_MAX_CHARS,
  type VerificationBatchMeta,
} from "./verification-batch.ts"
import { asCallable } from "../../../../test-support/tool-result.ts"

function fixture() {
  let time = 0
  const budget = createVerificationBudget({ epoch: () => 1000 + time, monotonic: () => time })
  budget.reset({ startedAtEpochMs: 1000, deadlineEpochMs: 361_000 })
  return {
    budget,
    advance(ms: number) {
      time += ms
    },
  }
}
function decode(result: ToolResult) {
  return JSON.parse(result.content.map((item) => ("text" in item ? item.text : "")).join("\n"))
}

test("batch executes every declared check, separates toolStatus from conclusion, and never certifies the whole task", async () => {
  const { budget } = fixture()
  const calls: unknown[] = []
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    authorizeVerificationCommand: async (args) => {
      calls.push(args)
      return args
    },
  })
  const raw = await batch.handler({
    commands: [
      { label: "one", command: "echo check-one" },
      { label: "two", command: "echo check-two" },
    ],
  })
  const result = decode(raw)
  assert.equal(raw.isError, undefined)
  assert.equal(calls.length, 2)
  for (const row of result.results) assert.ok(Number.isInteger(row.elapsedMs))
  for (const [key, value] of Object.entries(result.budget)) {
    if (key.endsWith("Ms")) assert.ok(Number.isInteger(value), key)
  }
  assert.equal(result.toolStatus, "ok")
  assert.equal(result.conclusion, "passed")
  assert.equal(result.status, "batch_passed")
  assert.equal(result.allDeclaredCommandsExecuted, true)
  assert.equal(result.fullTaskValidationCertified, false)
  assert.deepEqual(result.pending, [])
  assert.deepEqual(result.summary, {
    total: 2,
    passed: 2,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    denied: 0,
    invalid: 0,
    not_executed: 0,
  })
  const meta = raw._meta?.["cognia/verification"] as VerificationBatchMeta | undefined
  assert.equal(meta?.conclusion, "passed")
  assert.equal(meta?.toolStatus, "ok")
})

test("nested Bash uses the same timeout ceiling and deadline even if an approval consumed the turn", async () => {
  const { budget } = fixture()
  let deadlineAt = Date.now() + 60_000
  const calls: unknown[] = []
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    bashPolicy: { maxTimeoutMs: 1_400, deadlineAt: () => deadlineAt },
    authorizeVerificationCommand: async (args) => {
      calls.push(args)
      deadlineAt = Date.now() - 1
      return args
    },
  })
  const result = decode(
    await batch.handler({ commands: [{ label: "check", command: "echo unexpected" }] })
  )
  assert.deepEqual(calls, [{ command: "echo unexpected", description: "check", timeout: 1_400 }])
  assert.equal(result.results[0].status, "timed_out")
})

test("batch_failed is a successful tool result carrying a failed verification conclusion", async () => {
  const { budget } = fixture()
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    authorizeVerificationCommand: async (args) => args,
  })
  const raw = await batch.handler({
    commands: [
      { label: "fail", command: "exit 2" },
      { label: "next", command: "echo checked-next" },
    ],
  })
  const result = decode(raw)
  assert.equal(raw.isError, undefined, "batch_failed is a business conclusion, not a tool error")
  assert.equal(result.toolStatus, "ok")
  assert.equal(result.conclusion, "failed")
  assert.equal(result.status, "batch_failed")
  assert.deepEqual(
    result.results.map((row: { status: string }) => row.status),
    ["failed", "passed"]
  )
  assert.equal(result.results[0].exitCode, 2)
  assert.equal(result.results[1].exitCode, 0)
  const meta = raw._meta?.["cognia/verification"] as VerificationBatchMeta | undefined
  assert.equal(meta?.conclusion, "failed")
  assert.equal(meta?.summary.failed, 1)
  assert.equal(meta?.summary.passed, 1)
})

test("approval changes cannot detach work or start after budget expiry", async () => {
  const f = fixture()
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "verification-batch-"))
  try {
    const marker = path.join(directory, "never")
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`)}`
    const batch = createVerificationBatchTool({
      cwd: directory,
      verificationBudget: f.budget,
      authorizeVerificationCommand: async (args) => ({
        ...(args as object),
        run_in_background: true,
        detach: true,
      }),
    })
    const blocked = decode(
      await batch.handler({
        commands: [
          { label: "blocked", command },
          { label: "after", command: "echo never" },
        ],
      })
    )
    assert.equal(blocked.status, "incomplete")
    assert.equal(blocked.conclusion, "incomplete")
    // Invalid command is explicitly `invalid` (not lumped into `pending`); only subsequent unstarted commands are `pending`.
    assert.equal(blocked.results[0].status, "invalid")
    assert.match(blocked.results[0].reason, /cannot run in background/)
    assert.equal(blocked.results[1].status, "not_executed")
    assert.deepEqual(blocked.pending, ["after"])

    const expired = createVerificationBatchTool({
      cwd: directory,
      verificationBudget: f.budget,
      authorizeVerificationCommand: async (args) => {
        f.advance(360_000)
        return args
      },
    })
    const stopped = decode(await expired.handler({ commands: [{ label: "pending", command }] }))
    assert.equal(stopped.results[0].status, "timed_out")
    assert.equal(stopped.results[0].reason, "budget_elapsed_during_approval")
    assert.deepEqual(stopped.pending, [])
    await assert.rejects(fs.access(marker))
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("a cancelled call or changed turn cannot launch the next command and distinguishes cancelled from not_executed", async () => {
  const f = fixture()
  const abort = new AbortController()
  let approvals = 0
  const batch = createVerificationBatchTool({
    verificationBudget: f.budget,
    authorizeVerificationCommand: async (args) => {
      approvals++
      abort.abort()
      return args
    },
  })
  const result = decode(
    await batch.handler(
      {
        commands: [
          { label: "one", command: "echo never" },
          { label: "two", command: "echo never" },
        ],
      },
      { signal: abort.signal }
    )
  )
  assert.equal(approvals, 1)
  assert.equal(result.status, "incomplete")
  assert.equal(result.results[0].status, "cancelled")
  assert.equal(result.results[1].status, "not_executed")
  assert.deepEqual(result.pending, ["two"])

  f.budget.reset(undefined)
  const noTime = decode(
    await batch.handler({ commands: [{ label: "no time", command: "echo never" }] })
  )
  assert.equal(noTime.status, "incomplete")
  assert.equal(noTime.results[0].status, "not_executed")
  assert.deepEqual(noTime.pending, ["no time"])
})

test("a hanging approval is aborted at the batch deadline and recorded as timed_out (not denied)", async () => {
  const budget = createVerificationBudget()
  budget.reset({ startedAtEpochMs: Date.now(), deadlineEpochMs: Date.now() + 360_000 })
  let nestedSignal: AbortSignal | undefined
  const batch = createVerificationBatchTool({
    verificationBudget: budget,
    authorizeVerificationCommand: async (_args, signal) => {
      nestedSignal = signal
      return new Promise(() => {})
    },
  })
  const result = decode(
    await batch.handler({
      max_duration_ms: 20,
      commands: [
        { label: "waiting", command: "echo never" },
        { label: "second", command: "echo never" },
      ],
    })
  )
  assert.equal(nestedSignal?.aborted, true)
  assert.equal(result.status, "incomplete")
  assert.equal(result.results[0].status, "timed_out")
  assert.equal(result.results[1].status, "not_executed")
  assert.deepEqual(result.pending, ["second"])
})

test("a changed turn during approval prevents execution and records cancelled", async () => {
  const f = fixture()
  const batch = createVerificationBatchTool({
    verificationBudget: f.budget,
    authorizeVerificationCommand: async (args) => {
      f.budget.reset(undefined)
      return args
    },
  })
  const result = decode(
    await batch.handler({ commands: [{ label: "stale", command: "echo never" }] })
  )
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].status, "cancelled")
  assert.equal(result.results[0].reason, "turn_changed_during_approval")
  assert.deepEqual(result.pending, [])
})

test("running foreground work is terminated on batch deadline as timed_out while later checks stay not_executed", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "verification-timeout-"))
  const budget = createVerificationBudget()
  budget.reset({ startedAtEpochMs: Date.now(), deadlineEpochMs: Date.now() + 360_000 })
  try {
    const batch = createVerificationBatchTool({
      cwd: directory,
      verificationBudget: budget,
      authorizeVerificationCommand: async (args) => args,
    })
    const result = decode(
      await batch.handler({
        max_duration_ms: 150,
        commands: [
          { label: "slow", command: "sleep 10; echo escaped > escaped" },
          { label: "later", command: "echo bad > later" },
        ],
      })
    )
    assert.equal(result.status, "incomplete")
    assert.equal(result.results[0].status, "timed_out")
    assert.equal(result.results[1].status, "not_executed")
    assert.deepEqual(result.pending, ["later"])
    await assert.rejects(fs.access(path.join(directory, "escaped")))
    await assert.rejects(fs.access(path.join(directory, "later")))
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("denied command is reported as denied while subsequent commands are reported as not_executed", async () => {
  const f = fixture()
  const batch = createVerificationBatchTool({
    verificationBudget: f.budget,
    authorizeVerificationCommand: async () => {
      throw new Error("User declined bash execution")
    },
  })
  const result = decode(
    await batch.handler({
      commands: [
        { label: "denied-cmd", command: "echo nope" },
        { label: "unstarted-cmd", command: "echo later" },
      ],
    })
  )
  assert.equal(result.status, "incomplete")
  assert.equal(result.conclusion, "incomplete")
  assert.equal(result.results[0].status, "denied")
  assert.match(result.results[0].reason, /User declined/)
  assert.equal(result.results[1].status, "not_executed")
  assert.deepEqual(result.pending, ["unstarted-cmd"])
  assert.equal(result.summary.denied, 1)
  assert.equal(result.summary.not_executed, 1)
})

test("approval cannot substitute a different command or working directory", async () => {
  for (const change of [{ command: "echo changed" }, { workdir: "/tmp/changed" }]) {
    const f = fixture()
    const batch = createVerificationBatchTool({
      verificationBudget: f.budget,
      authorizeVerificationCommand: async (args) => ({ ...(args as object), ...change }),
    })
    const result = decode(
      await batch.handler({ commands: [{ label: "original", command: "echo original" }] })
    )
    assert.equal(result.status, "incomplete")
    assert.equal(result.results[0].status, "invalid")
    assert.match(result.results[0].reason, /require a new verification batch/)
    assert.deepEqual(result.pending, [])
  }
})

test("unchanged approved workdir is rechecked after a symlink changes", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "verification-scope-"))
  const safe = path.join(directory, "safe"),
    secret = path.join(directory, ".ssh"),
    alias = path.join(directory, "alias")
  await fs.mkdir(safe)
  await fs.mkdir(secret)
  await fs.symlink(safe, alias)
  try {
    const f = fixture()
    const batch = createVerificationBatchTool({
      cwd: directory,
      verificationBudget: f.budget,
      builtinProcessSandbox: { writableRoots: [directory] },
      authorizeVerificationCommand: async (args) => {
        await fs.unlink(alias)
        await fs.symlink(secret, alias)
        return args
      },
    })
    const result = decode(
      await batch.handler({
        commands: [{ label: "check", command: "echo never > marker", workdir: alias }],
      })
    )
    assert.equal(result.results[0].status, "denied")
    assert.match(result.results[0].reason, /workspace sandbox refused/)
    assert.deepEqual(result.pending, [])
    await assert.rejects(fs.access(path.join(secret, "marker")))
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test("the pre-spawn check runs after authorization and refuses a command without spawning it", async () => {
  const { budget } = fixture()
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batch-spawn-"))
  const marker = path.join(root, "ran")
  const order: string[] = []
  let open = true
  try {
    const batch = createVerificationBatchTool({
      cwd: root,
      verificationBudget: budget,
      authorizeVerificationCommand: async (args) => {
        order.push("authorized")
        // The authority closes after authorization returned, before the spawn.
        open = false
        return args
      },
      beforeVerificationCommand: () => {
        order.push("pre-spawn")
        if (!open) throw new Error("Worker tool admission is closed")
      },
    })
    const result = decode(
      await batch.handler({
        commands: [{ label: "one", command: `touch ${JSON.stringify(marker)}` }],
      })
    )
    assert.deepEqual(order, ["authorized", "pre-spawn"])
    assert.equal(result.results[0].status, "denied")
    assert.notEqual(result.status, "batch_passed")
    await assert.rejects(fs.access(marker))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("first-return output budgets keep passed logs concise with warnings+logRef and give failed checks diagnostic tails", async () => {
  const { budget } = fixture()
  const spillStore = createBashSpillStore({ sessionId: "verify-budget-session" })
  try {
    const batch = createVerificationBatchTool({
      cwd: os.tmpdir(),
      verificationBudget: budget,
      bashSpillStore: spillStore,
      authorizeVerificationCommand: async (args) => args,
    })
    const passCmd = `${JSON.stringify(process.execPath)} -e "console.log('WARNING: deprecated API'); console.log('ok '.repeat(4000))"`
    const failCmd = `${JSON.stringify(process.execPath)} -e "console.log('noise '.repeat(2000)); console.error('ASSERTION FAILED: expected 1 got 2'); process.exit(1)"`
    const result = decode(
      await batch.handler({
        commands: [
          { label: "verbose-pass", command: passCmd },
          { label: "verbose-fail", command: failCmd },
        ],
      })
    )
    assert.equal(result.conclusion, "failed")
    const passedRow = result.results[0]
    const failedRow = result.results[1]

    // Passed item is strictly budgeted, preserves warning, and spills full output to session-owned logRef.
    assert.equal(passedRow.status, "passed")
    assert.ok(passedRow.preview.length <= PASSED_PREVIEW_MAX_CHARS)
    assert.equal(passedRow.outputTruncated, true)
    assert.ok(passedRow.warnings.some((w: string) => /WARNING: deprecated API/.test(w)))
    assert.ok(passedRow.logRef?.path, "passed oversized output should carry a logRef")
    assert.equal(spillStore.ownsPath(passedRow.logRef.path), true)

    // Failed item gets a larger diagnostic tail retaining the assertion failure + logRef.
    assert.equal(failedRow.status, "failed")
    assert.ok(failedRow.preview.length <= FAILED_PREVIEW_MAX_CHARS)
    assert.match(failedRow.preview, /ASSERTION FAILED: expected 1 got 2/)
    assert.ok(failedRow.logRef?.path, "failed oversized output should carry a logRef")

    // Owner session can read back the logRef; another session is refused.
    const ownerRead = asCallable(createReadTool({ cwd: os.tmpdir(), bashSpillStore: spillStore }))
    const readOk = await ownerRead.handler({ file_path: passedRow.logRef.path, limit: 2 }, {})
    assert.ok(!readOk.isError)

    const alienStore = createBashSpillStore({ sessionId: "alien-verify-session" })
    const alienRead = asCallable(createReadTool({ cwd: os.tmpdir(), bashSpillStore: alienStore }))
    const readDenied = await alienRead.handler({ file_path: passedRow.logRef.path, limit: 2 }, {})
    assert.equal(readDenied.isError, true)
    assert.equal(readDenied._meta?.["cognia/failure"]?.kind, "permission-denied")
    await alienStore.dispose()
  } finally {
    await spillStore.dispose()
  }
})

test("opt-in max_concurrency runs independent checks in parallel while serializing approvals and preserving order", async () => {
  const { budget } = fixture()
  let activeApprovals = 0
  let maxConcurrentApprovals = 0
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    authorizeVerificationCommand: async (args) => {
      activeApprovals++
      maxConcurrentApprovals = Math.max(maxConcurrentApprovals, activeApprovals)
      await new Promise((r) => setTimeout(r, 15))
      activeApprovals--
      return args
    },
  })
  const slowEcho = (label: string, ms: number) =>
    `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('${label}'), ${ms})"`
  const result = decode(
    await batch.handler({
      max_concurrency: 2,
      commands: [
        { label: "first-slower", command: slowEcho("one", 100) },
        { label: "second-faster", command: slowEcho("two", 20) },
      ],
    })
  )
  assert.equal(maxConcurrentApprovals, 1, "per-command approvals must never overlap")
  assert.equal(result.concurrency, 2)
  assert.equal(result.conclusion, "passed")
  assert.deepEqual(
    result.results.map((r: { label: string; status: string }) => [r.label, r.status]),
    [
      ["first-slower", "passed"],
      ["second-faster", "passed"],
    ]
  )
})

test("fail_fast under concurrency stops unstarted commands and cancels slow siblings", async () => {
  const { budget } = fixture()
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    authorizeVerificationCommand: async (args) => args,
  })
  const result = decode(
    await batch.handler({
      max_concurrency: 2,
      fail_fast: true,
      commands: [
        { label: "fast-fail", command: "exit 1" },
        { label: "slow-sibling", command: "sleep 10" },
        { label: "third-unstarted", command: "echo never" },
      ],
    })
  )
  assert.equal(result.conclusion, "incomplete")
  assert.equal(result.reason, "fail_fast")
  assert.equal(result.results[0].status, "failed")
  assert.ok(result.results[1].status === "cancelled" || result.results[1].status === "not_executed")
  assert.equal(result.results[2].status, "not_executed")
  assert.ok(result.pending.includes("third-unstarted"))
})

test("denial under max_concurrency > 1 skips queued approvals instead of prompting for unexecuted checks", async () => {
  const { budget } = fixture()
  const authorizedCommands: string[] = []
  const batch = createVerificationBatchTool({
    cwd: os.tmpdir(),
    verificationBudget: budget,
    authorizeVerificationCommand: async (args) => {
      const cmd = (args as { command: string }).command
      authorizedCommands.push(cmd)
      if (cmd.includes("deny-me")) {
        await new Promise((r) => setTimeout(r, 15))
        throw new Error("Permission denied by user")
      }
      return args
    },
  })
  const result = decode(
    await batch.handler({
      max_concurrency: 2,
      commands: [
        { label: "first-denied", command: "echo deny-me" },
        { label: "second-queued", command: "echo second" },
        { label: "third-unstarted", command: "echo third" },
      ],
    })
  )
  assert.deepEqual(
    authorizedCommands,
    ["echo deny-me"],
    "queued commands must not invoke authorization after an earlier command is denied"
  )
  assert.equal(result.conclusion, "incomplete")
  assert.equal(result.reason, "command_denied")
  assert.deepEqual(
    result.results.map((r: { label: string; status: string }) => [r.label, r.status]),
    [
      ["first-denied", "denied"],
      ["second-queued", "not_executed"],
      ["third-unstarted", "not_executed"],
    ]
  )
  assert.deepEqual(result.pending, ["second-queued", "third-unstarted"])
})
