import { awaitCommandEnd, END_CHUNK_GRACE_MS, MAX_CAPTURED_CHARS } from "./await-command-end"
import type { IntegrationEvent, SessionInfo } from "./types"

const C = "\u001b]633;C;n\u0007"
const D = (code = 0) => `\u001b]633;D;n;${code}\u0007`

function fakeSession() {
  const taps = new Set<(bytes: Uint8Array) => void>()
  const integrations = new Set<(event: IntegrationEvent) => void>()
  const exits = new Set<(code: number | null) => void>()
  const infos = new Set<(info: SessionInfo) => void>()
  const info: SessionInfo = {
    id: "s",
    projectId: null,
    extensionId: null,
    origin: "local",
    shell: "bash",
  }
  return {
    info,
    onInfo: jest.fn((cb: (info: SessionInfo) => void) => {
      infos.add(cb)
      return () => infos.delete(cb)
    }),
    snapshot(capabilities: NonNullable<SessionInfo["integrationCapabilities"]>) {
      info.integrationCapabilities = capabilities
      for (const cb of [...infos]) cb(info)
    },
    tapData: jest.fn((cb: (bytes: Uint8Array) => void) => {
      taps.add(cb)
      return () => taps.delete(cb)
    }),
    onIntegration: jest.fn((cb: (event: IntegrationEvent) => void) => {
      integrations.add(cb)
      return () => integrations.delete(cb)
    }),
    onExit: jest.fn((cb: (code: number | null) => void) => {
      exits.add(cb)
      return () => exits.delete(cb)
    }),
    emit(text: string) {
      const bytes = new TextEncoder().encode(text)
      for (const cb of [...taps]) cb(bytes)
    },
    emitBytes(bytes: Uint8Array) {
      for (const cb of [...taps]) cb(bytes)
    },
    start() {
      for (const cb of [...integrations]) cb({ kind: "command_start" })
    },
    end(code: number | null) {
      for (const cb of [...integrations]) cb({ kind: "command_end", exit_code: code })
    },
    exit() {
      for (const cb of [...exits]) cb(null)
    },
    listenerCount: () => taps.size + integrations.size + exits.size + infos.size,
  }
}

afterEach(() => {
  jest.useRealTimers()
})

describe("awaitCommandEnd", () => {
  it("keeps a 600s wait past 120s and detaches on cancellation", async () => {
    jest.useFakeTimers()
    const session = fakeSession()
    const controller = new AbortController()
    const pending = awaitCommandEnd(session, { timeoutMs: 600_000, signal: controller.signal })
    jest.advanceTimersByTime(120_001)
    expect(jest.getTimerCount()).toBe(1)
    controller.abort()
    jest.advanceTimersByTime(600_000)
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(jest.getTimerCount()).toBe(0)
  })

  it.each([
    { commandStatus: false, degradedReason: null },
    { commandStatus: false, degradedReason: "shell_integration_unsupported:unknown" },
    { commandStatus: true, degradedReason: "shell_integration_ready_timeout" },
  ])("refuses unsupported integration before starting: %j", async (capabilities) => {
    jest.useFakeTimers()
    const session = fakeSession()
    session.snapshot({ osc633: false, cwdTracking: false, ...capabilities })
    const start = jest.fn()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000, start })
    expect(jest.getTimerCount()).toBe(0)
    // Advancing also makes the pre-fix regression fail without hanging the test.
    jest.advanceTimersByTime(1000)
    await expect(pending).resolves.toEqual({
      kind: "unsupported",
      reason: capabilities.degradedReason,
      started: false,
    })
    expect(start).not.toHaveBeenCalled()
    expect(session.tapData).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  it("refuses an in-flight wait when a snapshot reports readiness timeout", async () => {
    jest.useFakeTimers()
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 60_000 })
    session.snapshot({
      osc633: false,
      commandStatus: false,
      cwdTracking: false,
      degradedReason: "shell_integration_ready_timeout",
    })
    expect(jest.getTimerCount()).toBe(0)
    jest.advanceTimersByTime(60_000)
    await expect(pending).resolves.toEqual({
      kind: "unsupported",
      reason: "shell_integration_ready_timeout",
      started: false,
    })
    expect(session.listenerCount()).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
  })

  it.each([false, true])(
    "marks degradation after start as already submitted (synchronous=%s)",
    async (synchronous) => {
      jest.useFakeTimers()
      const session = fakeSession()
      const degrade = () =>
        session.snapshot({
          osc633: false,
          commandStatus: false,
          cwdTracking: false,
          degradedReason: "shell_integration_ready_timeout",
        })
      const start = jest.fn(() => {
        if (synchronous) degrade()
      })
      const pending = awaitCommandEnd(session, { timeoutMs: 60_000, start })
      expect(start).toHaveBeenCalledTimes(1)
      if (!synchronous) degrade()
      await expect(pending).resolves.toEqual({
        kind: "unsupported",
        reason: "shell_integration_ready_timeout",
        started: true,
      })
      expect(session.listenerCount()).toBe(0)
      expect(jest.getTimerCount()).toBe(0)
    }
  )

  it("attaches every listener before start runs", async () => {
    const session = fakeSession()
    session.snapshot({ osc633: true, commandStatus: true, cwdTracking: true, degradedReason: null })
    const order: string[] = []
    const pending = awaitCommandEnd(session, {
      timeoutMs: 1000,
      start: () => {
        order.push(`start:${session.listenerCount()}`)
        // A command that finishes synchronously inside the write is still seen.
        session.emit(`${C}hi\r\n`)
        session.end(0)
        session.emit(`${D(0)}$ `)
      },
    })
    await expect(pending).resolves.toEqual({
      kind: "ended",
      exitCode: 0,
      output: "hi",
      truncated: false,
    })
    expect(order).toEqual(["start:4"])
    expect(session.listenerCount()).toBe(0)
  })

  it("keeps a known exit code if the capture deadline falls inside the end chunk grace", async () => {
    jest.useFakeTimers()
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 20 })
    session.emit(C + "partial")
    session.end(4)
    jest.advanceTimersByTime(20)
    await expect(pending).resolves.toMatchObject({ kind: "ended", exitCode: 4, truncated: true })
    expect(session.listenerCount()).toBe(0)
    expect(jest.getTimerCount()).toBe(0)
  })

  it("waits for the chunk carrying the end marker after the integration event", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(`${C}line one\r\n`)
    session.end(2)
    // Still in the chunk that follows the event.
    session.emit(`line two\r\n${D(2)}$ `)
    await expect(pending).resolves.toMatchObject({
      kind: "ended",
      exitCode: 2,
      output: "line one\nline two",
      truncated: false,
    })
  })

  it.each([false, true])(
    "keeps the PTY start marker after a previous raw end (waiting for start=%s)",
    async (requireCommandStart) => {
      const session = fakeSession()
      const pending = awaitCommandEnd(session, { timeoutMs: 1000, requireCommandStart })
      session.emit(C + "older" + D(7) + "$ " + C.slice(0, 3))
      session.emit(C.slice(3))
      session.start()
      session.emit("current" + D(0))
      session.end(0)
      await expect(pending).resolves.toEqual({
        kind: "ended",
        exitCode: 0,
        output: "current",
        truncated: false,
      })
    }
  )

  it("keeps the first command when the next start is batched ahead of the prior raw end", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(C + "current")
    session.end(2)
    session.start()
    session.emit(D(2) + C + "later" + D(0))
    await expect(pending).resolves.toEqual({
      kind: "ended",
      exitCode: 2,
      output: "current",
      truncated: false,
    })
  })

  it("settles at once when the end marker already arrived", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(`${C}out\r\n${D(0)}`)
    session.end(0)
    await expect(pending).resolves.toMatchObject({ kind: "ended", output: "out" })
  })

  it("falls back to what it has when the end chunk never comes", async () => {
    jest.useFakeTimers()
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 10_000 })
    session.emit(`${C}partial\r\n$ `)
    session.end(0)
    jest.advanceTimersByTime(END_CHUNK_GRACE_MS)
    await expect(pending).resolves.toEqual({
      kind: "ended",
      exitCode: 0,
      output: "partial",
      truncated: true,
    })
  })

  it("keeps the captured tail and marks a missing pre-exec chunk", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(`tail\r\n${D(0)}`)
    session.end(0)
    await expect(pending).resolves.toEqual({
      kind: "ended",
      exitCode: 0,
      output: "tail",
      truncated: true,
    })
  })

  it("decodes multi-byte characters split across chunks", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    const bytes = new TextEncoder().encode(`${C}你好\r\n`)
    // Split inside the three-byte encoding of 你.
    const cut = new TextEncoder().encode(C).length + 1
    session.emitBytes(bytes.slice(0, cut))
    session.emitBytes(bytes.slice(cut))
    session.end(0)
    session.emit(D(0))
    await expect(pending).resolves.toMatchObject({ output: "你好" })
  })

  it("keeps the newest output and flags truncation past the cap", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(C)
    session.emit("x".repeat(MAX_CAPTURED_CHARS))
    session.emit("TAIL\r\n")
    session.end(0)
    session.emit(D(0))
    const result = await pending
    expect(result.kind).toBe("ended")
    if (result.kind !== "ended") return
    expect(result.truncated).toBe(true)
    expect(result.output.endsWith("TAIL")).toBe(true)
    expect(result.output.length).toBeLessThanOrEqual(MAX_CAPTURED_CHARS)
  })

  it("times out when no command_end arrives", async () => {
    jest.useFakeTimers()
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 500 })
    jest.advanceTimersByTime(500)
    await expect(pending).resolves.toEqual({ kind: "timeout" })
    expect(session.listenerCount()).toBe(0)
  })

  it("reports a shell that exited before the command finished", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.exit()
    await expect(pending).resolves.toEqual({ kind: "exited" })
  })

  it("ignores a second command_end once one was taken", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, { timeoutMs: 1000 })
    session.emit(`${C}first\r\n`)
    session.end(0)
    session.end(9)
    session.emit(D(0))
    await expect(pending).resolves.toMatchObject({ exitCode: 0, output: "first" })
  })
})

describe("A10 / A28 regressions", () => {
  it("A10: requireCommandStart ignores prior command_end until a fresh command_start arrives", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, {
      timeoutMs: 1000,
      requireCommandStart: true,
    })
    session.emit("old output\r\n")
    session.end(7)
    // Prior command ended — waiter must still be pending for our own command.
    session.emit(`${C}new output\r\n${D(0)}`)
    for (const cb of [...session.onIntegration.mock.calls.map((c) => c[0])]) {
      cb({ kind: "command_start" })
    }
    session.emit(`${C}new output\r\n${D(0)}`)
    session.end(0)
    await expect(pending).resolves.toMatchObject({
      kind: "ended",
      exitCode: 0,
      output: "new output",
    })
  })

  it("A10: surfaces rejected async start() write as write_failed immediately", async () => {
    const session = fakeSession()
    const pending = awaitCommandEnd(session, {
      timeoutMs: 1000,
      start: () => Promise.reject(new Error("host rejected stdin")),
    })
    await expect(pending).resolves.toEqual({
      kind: "write_failed",
      message: "host rejected stdin",
    })
  })

  it("A28: settles stale waiter as exited when shellGeneration changes after SSH reconnect", async () => {
    const session = fakeSession()
    session.info.shellGeneration = 0
    const pending = awaitCommandEnd(session, { timeoutMs: 5000 })
    session.info.shellGeneration = 1
    session.snapshot({ osc633: true, commandStatus: true, cwdTracking: true, degradedReason: null })
    await expect(pending).resolves.toEqual({ kind: "exited" })
  })
})
