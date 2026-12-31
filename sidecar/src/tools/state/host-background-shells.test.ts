import assert from "node:assert/strict"
import test from "node:test"

import type { BgShellRegistry } from "./background-shells.ts"
import {
  applyLineFilter,
  createHostBgShellRegistry,
  createSessionBgShellRegistry,
} from "./host-background-shells.ts"
import type { HostReadResult, HostRpcCaller } from "./host-background-shells.ts"

type Params = Record<string, unknown>

interface Call {
  method: string
  params: Params
  options: { timeoutMs?: number } | undefined
}

/**
 * Scriptable fake host. `handlers[method]` receives params and returns the
 * result; calls are recorded so tests can assert on the wire traffic.
 */
function fakeHost(handlers: Record<string, (params: Params) => unknown>) {
  const calls: Call[] = []
  const hostRpc: HostRpcCaller = {
    async call(method, params, options) {
      calls.push({ method, params: params as Params, options })
      const handler = handlers[method]
      if (!handler) throw new Error(`unexpected host_rpc method ${method}`)
      return handler(params as Params)
    },
  }
  return { calls, hostRpc }
}

/** The `i`th recorded call. */
function nth(calls: Call[], i: number): Call {
  const call = calls[i]
  assert.ok(call, `no host call #${i}`)
  return call
}

/** Narrow a read to its success branch. */
function ok(result: HostReadResult): Extract<HostReadResult, { ok: true }> {
  assert.ok(result.ok, "expected a successful read")
  return result
}

/** The reason of a failed result. */
function reasonOf(result: { ok: true } | { ok: false; reason: string }): string {
  assert.ok(!result.ok, "expected a failure")
  return result.reason
}

function slice({
  data = "",
  nextOffset = 0,
  status = "running",
  exitCode = null,
  hasMore = false,
}: {
  data?: string
  nextOffset?: number
  status?: string
  exitCode?: number | null
  hasMore?: boolean
}) {
  return { data, nextOffset, status, exitCode, hasMore, fromOffset: 0 }
}

test("applyLineFilter keeps only matching lines", () => {
  assert.equal(applyLineFilter("a\nERROR x\nb", "ERROR"), "ERROR x")
  assert.equal(applyLineFilter("a\nb", "ERROR"), "")
})

test("applyLineFilter passes text through unchanged for an invalid regex", () => {
  // Degrading to "no filter" matches the previous implementation's tolerance;
  // failing the whole read on a bad pattern would be worse.
  assert.equal(applyLineFilter("a\nb", "([unclosed"), "a\nb")
})

test("applyLineFilter is a no-op without a filter", () => {
  assert.equal(applyLineFilter("a\nb", undefined), "a\nb")
  assert.equal(applyLineFilter("", "x"), "")
})

test("spawnBackground sends the session owner and returns the host record", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.spawn": () => ({ id: "job-1", command: "pnpm dev", startedAtMs: 1 }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const entry = await reg.spawnBackground({
    command: "pnpm dev",
    shell: "/bin/sh",
    shellArgs: ["-c", "pnpm dev"],
    cwd: "/repo",
    env: { PATH: "/usr/bin" },
  })

  assert.equal(entry.id, "job-1")
  assert.deepEqual(nth(calls, 0).params.owner, { kind: "session", sessionId: "s1" })
  assert.equal(nth(calls, 0).params.program, "/bin/sh")
  assert.deepEqual(nth(calls, 0).params.args, ["-c", "pnpm dev"])
})

// ADR-0249: the start carries the conversation the job reports into, so an
// exit that lands before this call returns already names it.
test("spawnBackground passes the delivery contract into the start itself", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.spawn": () => ({ id: "job-1", command: "pnpm test", startedAtMs: 1 }),
  })
  const reg = createHostBgShellRegistry({
    hostRpc,
    sessionId: "executor-1",
    delivery: { sessionId: "chat-1", runId: "execution:agent:r1" },
  })
  const spawnOptions = {
    command: "pnpm test",
    shell: "/bin/sh",
    shellArgs: ["-c", "pnpm test"],
    cwd: "/repo",
  }
  await reg.spawnBackground(spawnOptions)
  await reg.spawnBackground({ ...spawnOptions, notify: "none" })
  const spawns = calls.filter((call) => call.method === "jobs.spawn")
  assert.deepEqual(nth(spawns, 0).params.owner, { kind: "session", sessionId: "executor-1" })
  assert.deepEqual(nth(spawns, 0).params.delivery, {
    sessionId: "chat-1",
    runId: "execution:agent:r1",
    notify: "on_exit",
  })
  assert.deepEqual(nth(spawns, 1).params.delivery, {
    sessionId: "chat-1",
    runId: "execution:agent:r1",
    notify: "none",
  })
})

// The previous agent process ended and left a job running. This one's first
// executor of the conversation owns it from then on.
test("a conversation gets back the jobs its previous agent process left running", async () => {
  const job = { id: "job-1", command: "pnpm dev", status: "running", startedAtMs: 1 }
  const { hostRpc, calls } = fakeHost({
    "jobs.return": () => ({ jobs: [job] }),
    "jobs.list": () => ({ jobs: [job], originSessionId: "executor-2" }),
    "jobs.killOwnedBy": () => ({ killed: ["job-1"] }),
  })
  const delivery = { sessionId: "chat-restarted" }
  const first = createHostBgShellRegistry({ hostRpc, sessionId: "executor-2", delivery })
  assert.equal(await first.hasRunningProcesses(), true)
  assert.equal(nth(calls, 0).method, "jobs.return")
  assert.deepEqual(nth(calls, 0).params, {
    owner: { kind: "session", sessionId: "executor-2" },
    conversationId: "chat-restarted",
  })
  assert.deepEqual(
    (await first.list()).map((row) => row.id),
    ["job-1"]
  )
  await first.killAll()
  assert.equal(nth(calls, calls.length - 1).method, "jobs.killOwnedBy")

  // Whatever a later executor finds belongs to one of this process.
  createHostBgShellRegistry({ hostRpc, sessionId: "executor-3", delivery })
  assert.equal(calls.filter((call) => call.method === "jobs.return").length, 1)
})

test("a child run gets no jobs back, and a refusal is asked again by the next executor", async () => {
  let answers = 0
  const { hostRpc, calls } = fakeHost({
    "jobs.return": () => {
      if (answers++ === 0) throw new Error("the host is busy")
      return { jobs: [] }
    },
  })
  const delivery = { sessionId: "chat-refused" }
  const processOrigin = { childRunId: "child", dispatchEpoch: 1 }
  createHostBgShellRegistry({ hostRpc, sessionId: "e1", delivery, processOrigin })
  assert.equal(calls.length, 0)
  for (const sessionId of ["e2", "e3", "e4"])
    assert.equal(
      await createHostBgShellRegistry({ hostRpc, sessionId, delivery }).hasRunningProcesses(),
      false
    )
  assert.deepEqual(
    calls.map((call) => (call.params.owner as { sessionId: string }).sessionId),
    ["e2", "e3"]
  )
})

test("a registry with no conversation starts jobs without a delivery contract", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.spawn": () => ({ id: "job-1", command: "true", startedAtMs: 1 }),
  })
  await createHostBgShellRegistry({ hostRpc, sessionId: "executor-1" }).spawnBackground({
    command: "true",
    shell: "/bin/sh",
    shellArgs: ["-c", "true"],
  })
  assert.equal("delivery" in nth(calls, 0).params, false)
})

test("detach promotes lifetime ownership but retains its immutable dispatch origin", async () => {
  const { hostRpc, calls } = fakeHost({ "jobs.spawn": () => ({ id: "job-1", startedAtMs: 1 }) })
  const reg = createHostBgShellRegistry({
    hostRpc,
    sessionId: "s1",
    processOrigin: { childRunId: "child", dispatchEpoch: 4 },
  })

  await reg.spawnBackground({ command: "x", shell: "sh", shellArgs: [], cwd: "/", detach: true })
  assert.deepEqual(nth(calls, 0).params.owner, { kind: "app" })
  assert.deepEqual(nth(calls, 0).params.origin, {
    sessionId: "s1",
    childRunId: "child",
    dispatchEpoch: 4,
  })
})

test("jobs with terminal leaders stay live until the Host confirms their groups empty", async () => {
  let groupRunning = true
  const { hostRpc } = fakeHost({
    "jobs.spawn": () => ({ id: "job", startedAtMs: 1 }),
    "jobs.list": () => ({
      originSessionId: "origin",
      jobs: [{ id: "job", status: "exited", processGroupRunning: groupRunning, startedAtMs: 1 }],
    }),
    "jobs.killOwnedBy": () => {
      groupRunning = false
      return { killed: ["job"] }
    },
  })
  const registry = createHostBgShellRegistry({
    hostRpc,
    sessionId: "origin",
    processOrigin: { childRunId: "child", dispatchEpoch: 1 },
  })
  await registry.spawnBackground({ command: "sleep 60 & exit 0", shell: "sh", shellArgs: [] })
  assert.equal((await registry.list())[0]?.status, "exited")
  assert.equal(await registry.hasRunningProcesses(), false)
  assert.equal(await registry.hasLiveProcesses(), true)
  await registry.killAll()
  assert.equal((await registry.list())[0]?.status, "exited")
  assert.equal(await registry.hasLiveProcesses(), false)
})

test("read advances the cursor so the next read returns only new bytes", async () => {
  let call = 0
  const { hostRpc, calls } = fakeHost({
    "jobs.read": () => {
      call += 1
      return call === 1
        ? slice({ data: "first", nextOffset: 5 })
        : slice({ data: "second", nextOffset: 11 })
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  assert.equal(ok(await reg.read("job-1")).data, "first")
  assert.equal(nth(calls, 0).params.fromOffset, 0)
  assert.equal(ok(await reg.read("job-1")).data, "second")
  assert.equal(nth(calls, 1).params.fromOffset, 5, "second read resumes at the cursor")
})

test("an explicit fromOffset is a look-back that does not disturb the cursor", async () => {
  // This is only safe because host reads are non-destructive — the whole point
  // of moving from a consume-once cursor to byte offsets.
  const { hostRpc, calls } = fakeHost({
    "jobs.read": (p) =>
      p.fromOffset === 0
        ? slice({ data: "head", nextOffset: 4 })
        : slice({ data: "tail", nextOffset: 8 }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  await reg.read("job-1") // cursor → 4
  await reg.read("job-1", { fromOffset: 0 }) // look-back, cursor unchanged
  await reg.read("job-1")

  assert.equal(nth(calls, 2).params.fromOffset, 4, "cursor survived the look-back")
})

test("read surfaces a host error as ok:false instead of throwing", async () => {
  const { hostRpc } = fakeHost({
    "jobs.read": () => {
      throw new Error("no job with id ghost")
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })
  assert.match(reasonOf(await reg.read("ghost")), /no job with id ghost/)
})

test("waitForOutput returns on the first bytes when no filter is given", async () => {
  const { hostRpc } = fakeHost({
    "jobs.wait": () => slice({ data: "hello", nextOffset: 5 }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const r = ok(await reg.waitForOutput("job-1", { waitMs: 1000 }))
  assert.equal(r.data, "hello")
  assert.equal(r.status, "running")
})

test("a filtered wait keeps polling until the pattern matches", async () => {
  // THE regression test for the old filter bug: the previous registry advanced
  // its cursor in `read()` and applied the filter afterwards, so non-matching
  // bytes were consumed and a filtered wait could never wait for a pattern.
  const chunks = [
    slice({ data: "compiling...\n", nextOffset: 13 }),
    slice({ data: "still going\n", nextOffset: 25 }),
    slice({ data: "server ready\n", nextOffset: 38 }),
  ]
  let i = 0
  const { hostRpc, calls } = fakeHost({ "jobs.wait": () => chunks[i++] })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const r = ok(await reg.waitForOutput("job-1", { filter: "ready", waitMs: 5000 }))
  assert.equal(r.data, "server ready")
  assert.equal(calls.length, 3, "polled until the pattern appeared")
  // And the intervening output was not lost — the cursor tracks the raw stream.
  assert.equal(r.nextOffset, 38)
})

test("a filtered wait gives up when the job exits without matching", async () => {
  const { hostRpc } = fakeHost({
    "jobs.wait": () =>
      slice({ data: "no match here\n", nextOffset: 14, status: "exited", exitCode: 1 }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const r = ok(await reg.waitForOutput("job-1", { filter: "ready", waitMs: 5000 }))
  assert.equal(r.data, "", "no matching lines")
  assert.equal(r.status, "exited")
  assert.equal(r.exitCode, 1)
})

test("waitForOutput passes an rpc timeout that outlasts the host-side wait", async () => {
  // Without the margin a healthy long-poll would trip the client's own timeout.
  const { hostRpc, calls } = fakeHost({
    "jobs.wait": () => slice({ data: "x", nextOffset: 1 }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  await reg.waitForOutput("job-1", { waitMs: 10_000 })
  const { options, params } = nth(calls, 0)
  assert.ok(
    Number(options?.timeoutMs) > Number(params.waitMs),
    `rpc timeout ${options?.timeoutMs} must exceed wait ${String(params.waitMs)}`
  )
})

test("waitForOutput clamps the budget to the 30s schema cap", async () => {
  const { hostRpc, calls } = fakeHost({ "jobs.wait": () => slice({ data: "x", nextOffset: 1 }) })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  await reg.waitForOutput("job-1", { waitMs: 999_999 })
  const { waitMs } = nth(calls, 0).params
  assert.ok(Number(waitMs) <= 30_000, `got ${String(waitMs)}`)
})

test("kill scopes the request to the calling session", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.kill": () => ({ id: "job-1", exitCode: null, status: "killed" }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const r = await reg.kill("job-1")
  assert.equal(r.ok, true)
  assert.deepEqual(nth(calls, 0).params.requester, { kind: "session", sessionId: "s1" })
})

test("kill reports a host rejection rather than pretending it worked", async () => {
  const { hostRpc } = fakeHost({
    "jobs.kill": () => {
      throw new Error("job job-9 is owned by another session")
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  assert.match(reasonOf(await reg.kill("job-9")), /owned by another session/)
})

test("killAll explicitly includes origin-tagged detached jobs", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.spawn": () => ({ id: "job-1", startedAtMs: 1 }),
    "jobs.killOwnedBy": () => ({ killed: ["job-1"] }),
  })
  const reg = createHostBgShellRegistry({
    hostRpc,
    sessionId: "s1",
    processOrigin: { childRunId: "child", dispatchEpoch: 1 },
  })

  await reg.spawnBackground({ command: "work", shell: "sh", shellArgs: [], detach: true })
  await reg.killAll()
  assert.deepEqual(nth(calls, 1).params, {
    owner: { kind: "session", sessionId: "s1" },
    includeOrigin: true,
  })
})

test("killAll swallows host failures so teardown never throws", async () => {
  const { hostRpc } = fakeHost({
    "jobs.spawn": () => ({ id: "job-1", startedAtMs: 1 }),
    "jobs.killOwnedBy": () => {
      throw new Error("host gone")
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })
  await reg.spawnBackground({ command: "work", shell: "sh", shellArgs: [] })
  await reg.killAll()
})

test("teardown drains an admitted spawn and refuses late background tools", async () => {
  let accept!: () => void
  const admission = new Promise<void>((resolve) => {
    accept = resolve
  })
  const { hostRpc, calls } = fakeHost({
    "jobs.spawn": async () => {
      await admission
      return { id: "job", startedAtMs: 1 }
    },
    "jobs.killOwnedBy": () => ({ killed: ["job"] }),
  })
  const registry = createHostBgShellRegistry({ hostRpc, sessionId: "closing" })
  const options = { command: "work", shell: "/bin/sh", shellArgs: ["-c", "work"] }
  const spawning = registry.spawnBackground(options)
  const disposing = registry.killAll()
  await assert.rejects(registry.spawnBackground(options), /registry is closing/)
  assert.deepEqual(
    calls.map((call) => call.method),
    ["jobs.spawn"]
  )
  accept()
  await Promise.all([spawning, disposing])
  assert.deepEqual(
    calls.map((call) => call.method),
    ["jobs.spawn", "jobs.killOwnedBy"]
  )
})

test("ordinary list keeps its owner-only scope and legacy row shape", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.list": () => ({
      jobs: [
        {
          id: "job-1",
          command: "pnpm dev",
          cwd: "/repo",
          status: "exited",
          processGroupRunning: false,
          exitCode: 0,
          startedAtMs: 1_000,
          endedAtMs: 3_000,
          owner: { kind: "session", sessionId: "s1" },
          droppedOutputBytes: 0,
        },
      ],
    }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const [row] = await reg.list()
  assert.ok(row)
  assert.equal(row.id, "job-1")
  assert.equal(row.status, "exited")
  assert.equal(row.exitCode, 0)
  assert.equal(row.durationMs, 2_000)
  assert.equal(row.cwd, "/repo")
  assert.deepEqual(nth(calls, 0).params, { owner: { kind: "session", sessionId: "s1" } })
})

test("unknown group liveness stays live while retaining the leader's terminal status", async () => {
  // An interrupted leader supplies no process-group proof.
  const { hostRpc } = fakeHost({
    "jobs.list": () => ({
      originSessionId: "s1",
      jobs: [
        { id: "j", command: "x", cwd: "/", status: "interrupted", startedAtMs: 1, endedAtMs: 2 },
      ],
    }),
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })

  const [row] = await reg.list()
  assert.ok(row)
  assert.equal(row.status, "exited")
  assert.equal(row.terminalStatus, "interrupted")
})

test("list surfaces a host failure instead of reporting zero shells", async () => {
  // An empty array is a factual claim ("this session has no background
  // shells"). Swallowing the RPC failure made "we could not ask the host" look
  // identical to "there are none", and `list_shells` rendered that as a normal
  // success — so the model concluded its background job had vanished.
  const { hostRpc } = fakeHost({
    "jobs.list": () => {
      throw new Error("host gone")
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s1" })
  await assert.rejects(() => reg.list(), /host gone/)
})

test("an owner-only Host response cannot prove that promoted processes stopped", async () => {
  const { hostRpc } = fakeHost({
    "jobs.spawn": () => ({ id: "detached", startedAtMs: 1 }),
    "jobs.killOwnedBy": () => ({ killed: [] }),
    "jobs.list": () => ({ jobs: [] }),
  })
  const registry = createHostBgShellRegistry({
    hostRpc,
    sessionId: "origin",
    processOrigin: { childRunId: "child", dispatchEpoch: 1 },
  })
  await registry.spawnBackground({ command: "work", shell: "sh", shellArgs: [], detach: true })
  await registry.killAll()
  await assert.rejects(registry.list(), /authoritative origin jobs list/)
})

test("explicit sidecar host uses local jobs despite an RPC object", async () => {
  // With the sidecar named as the host, the in-process registry answers.
  const registry = createSessionBgShellRegistry({
    hostRpc: {
      call() {
        throw new Error("CLI has no jobs RPC")
      },
    },
    sessionId: "cli",
    backgroundProcessHost: "sidecar",
  }) as BgShellRegistry
  try {
    const entry = registry.spawnBackground({
      command: "fixture",
      shell: process.execPath,
      shellArgs: ["-e", "console.log('LOCAL_BACKGROUND_READY')"],
    })
    assert.equal(typeof entry.pid, "number")
    let output = ""
    for (let i = 0; i < 100; i++) {
      const result = await registry.waitForOutput(entry.id, { waitMs: 50 })
      assert.ok(result.ok)
      output += result.data
      if (result.status === "exited") break
    }
    assert.match(output, /LOCAL_BACKGROUND_READY/)
    assert.deepEqual(registry.killByPid(2147483647), { matched: false })
    assert.equal(registry.killByPid(entry.pid!).matched, true)
  } finally {
    await registry.killAll()
  }
})

test("Windows-shaped Host lifecycle exits without converting an acknowledgement into proof", async () => {
  const { hostRpc } = fakeHost({
    "jobs.spawn": () => ({ id: "job", startedAtMs: 1 }),
    "jobs.list": () => ({
      originSessionId: "origin",
      jobs: [{ id: "job", status: "exited", processGroupRunning: false, startedAtMs: 1 }],
    }),
    "jobs.killOwnedBy": () => ({ killed: [] }),
  })
  const registry = createHostBgShellRegistry({
    hostRpc,
    sessionId: "origin",
    groupProofSupported: false,
  })
  await registry.spawnBackground({ command: "exit 0", shell: "sh", shellArgs: [] })
  assert.equal((await registry.list())[0]?.status, "exited")
  assert.equal(await registry.hasRunningProcesses(), false)
  await registry.killAll()
  assert.equal(await registry.hasLiveProcesses(), true)
})

test("leader lifecycle stays readable after the Host marks the executor's proof unconfirmed", async () => {
  const { hostRpc } = fakeHost({
    "jobs.spawn": () => ({ id: "job", startedAtMs: 1 }),
    "jobs.list": (params) => {
      // The proof-gated read refuses; only the lifecycle read answers.
      if (params.lifecycle !== true) throw new Error("origin session stop unconfirmed")
      return {
        originSessionId: "origin",
        jobs: [{ id: "job", status: "exited", startedAtMs: 1 }],
      }
    },
  })
  const registry = createHostBgShellRegistry({
    hostRpc,
    sessionId: "origin",
    processOrigin: { childRunId: "child", dispatchEpoch: 1 },
  })
  await registry.spawnBackground({ command: "exit 0", shell: "sh", shellArgs: [] })
  assert.equal(await registry.hasRunningProcesses(), false)
  await assert.rejects(registry.hasLiveProcesses(), /stop unconfirmed/)
})

test("filtered waits scan past a split match in live and completed logs within the character cap", async () => {
  for (const status of ["running", "exited"]) {
    const text = "x".repeat(100) + "READY"
    const { hostRpc, calls } = fakeHost({
      "jobs.wait": ({ fromOffset, maxBytes }) => {
        const start = Number(fromOffset)
        const next = Math.min(text.length, start + Number(maxBytes), start < 102 ? 102 : Infinity)
        return slice({
          data: text.slice(start, next),
          nextOffset: next,
          status,
          hasMore: next < text.length,
        })
      },
    })
    const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
    const result = ok(
      await reg.waitForOutput("job", { filter: "READY", maxChars: 10, waitMs: 1000 })
    )
    assert.match(result.data, /READY/)
    assert.ok(result.data.length <= 10)
    assert.equal(result.nextOffset, text.length)
    assert.equal(result.hasMore, false)
    assert.equal(calls.length, 2)
  }
})

test("host pages count Unicode codepoints while look-backs preserve the byte cursor", async () => {
  const text = "A中🙂éZ"
  const read = ({ fromOffset, maxBytes }: Params) => {
    const start = Number(fromOffset)
    const bytes = Buffer.from(text)
    let end = Math.min(bytes.length, start + Number(maxBytes))
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
    return slice({
      data: bytes.subarray(start, end).toString(),
      nextOffset: end,
      status: "exited",
      hasMore: end < bytes.length,
    })
  }
  const { hostRpc } = fakeHost({ "jobs.read": read, "jobs.wait": read })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
  let seen = ""
  for (const char of text) {
    const page = ok(await reg.waitForOutput("job", { maxChars: 1, waitMs: 100 }))
    assert.equal(page.data, char)
    seen += char
    assert.equal(page.nextOffset, Buffer.byteLength(seen))
    assert.equal(page.hasMore, seen !== text)
    assert.equal(ok(await reg.read("job", { fromOffset: 1, maxChars: 1 })).data, "中")
  }
})

test("host filtered waits return on a quiet timeout without repeatedly issuing empty calls", async () => {
  const { hostRpc, calls } = fakeHost({ "jobs.wait": () => slice({}) })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
  assert.equal(ok(await reg.waitForOutput("job", { filter: "ready", waitMs: 25 })).data, "")
  assert.equal(calls.length, 1)
})

test("filtered scans stop at a finite byte budget and report more unread history", async () => {
  const { hostRpc, calls } = fakeHost({
    "jobs.read": ({ fromOffset, maxBytes }) => {
      const result = "x".repeat(Number(maxBytes))
      return slice({
        data: result,
        nextOffset: Number(fromOffset) + result.length,
        hasMore: true,
        status: "exited",
      })
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
  const output = ok(await reg.read("job", { filter: "absent", maxChars: 1 }))
  assert.equal(output.nextOffset, 256 * 1024)
  assert.equal(output.hasMore, true)
  assert.equal(output.data, "")
  assert.ok(calls.length < 12)
})

test("a returned match leaves the next unscanned split line available", async () => {
  const source = "READY\n" + "x".repeat(29_992) + "READY\n"
  const { hostRpc } = fakeHost({
    "jobs.read": ({ fromOffset, maxBytes }) => {
      const start = Number(fromOffset)
      const data = source.slice(start, start + Number(maxBytes))
      return {
        ...slice({
          data,
          nextOffset: start + data.length,
          status: "exited",
          hasMore: start + data.length < source.length,
        }),
        fromOffset: start,
      }
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
  const read = async () => ok(await reg.read("job", { filter: "READY", maxChars: 10 }))
  const first = await read()
  assert.equal(first.data, "READY")
  assert.equal(first.nextOffset, 6)
  const second = await read()
  assert.match(second.data, /READY/)
  assert.equal(second.nextOffset, source.length)
})

test("older hosts returning a lossy string never move a valid prefix cursor backwards", async () => {
  const bytes = Buffer.from([65, 255, 66])
  const { hostRpc } = fakeHost({
    "jobs.read": ({ fromOffset }) => {
      const start = Number(fromOffset)
      return {
        ...slice({
          data: bytes.subarray(start).toString(),
          nextOffset: bytes.length,
          status: "exited",
        }),
        fromOffset: start,
      }
    },
  })
  const reg = createHostBgShellRegistry({ hostRpc, sessionId: "s" })
  for (const [index, char] of [..."A�B"].entries()) {
    const page = ok(await reg.read("job", { maxChars: 1 }))
    assert.equal(page.data, char)
    assert.equal(page.nextOffset, index + 1)
  }
})
