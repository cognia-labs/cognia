import {
  attachProfileStartupCommands,
  runStartupCommands,
  STARTUP_COMMAND_DELAY_MS,
  STARTUP_COMMAND_TIMEOUT_MS,
  type StartupCommandSession,
} from "./startup-commands"

function makeSession(opts: { hasIntegration?: boolean } = {}): StartupCommandSession & {
  written: string[]
  promptCbs: Array<() => void>
  triggerPrompt: () => void
} {
  const written: string[] = []
  const promptCbs: Array<() => void> = []

  return {
    written,
    promptCbs,
    write: (data) => {
      written.push(data)
    },
    onNextPrompt:
      opts.hasIntegration !== false
        ? (cb) => {
            promptCbs.push(cb)
            return () => {
              const idx = promptCbs.indexOf(cb)
              if (idx >= 0) promptCbs.splice(idx, 1)
            }
          }
        : undefined,
    triggerPrompt: () => {
      const cb = promptCbs.shift()
      if (cb) cb()
    },
  }
}

jest.useFakeTimers()

/** Flush the microtask queue so Promises resolve between timer ticks. */
async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

describe("startup-commands", () => {
  afterEach(() => {
    jest.clearAllTimers()
  })

  it("writes all commands to the PTY with \\r appended", async () => {
    const session = makeSession({ hasIntegration: false })
    runStartupCommands(session, ["echo hello", "ls"])

    // First command is written immediately.
    expect(session.written).toContain("echo hello\r")

    // After delay, second command fires.
    jest.advanceTimersByTime(STARTUP_COMMAND_DELAY_MS + 10)
    await flushMicrotasks()
    expect(session.written).toContain("ls\r")
  })

  it("waits for prompt between commands when shell integration is available", async () => {
    const session = makeSession({ hasIntegration: true })
    runStartupCommands(session, ["cmd1", "cmd2", "cmd3"])

    // First command fires immediately.
    await flushMicrotasks()
    expect(session.written).toEqual(["cmd1\r"])

    // Second command waits for prompt.
    session.triggerPrompt()
    await flushMicrotasks()
    expect(session.written).toEqual(["cmd1\r", "cmd2\r"])

    // Third command waits for next prompt.
    session.triggerPrompt()
    await flushMicrotasks()
    expect(session.written).toEqual(["cmd1\r", "cmd2\r", "cmd3\r"])
  })

  it("falls back to delay when shell integration is not available", async () => {
    const session = makeSession({ hasIntegration: false })
    runStartupCommands(session, ["a", "b"])

    expect(session.written).toEqual(["a\r"])

    jest.advanceTimersByTime(STARTUP_COMMAND_DELAY_MS + 10)
    await flushMicrotasks()
    expect(session.written).toEqual(["a\r", "b\r"])
  })

  it("times out and proceeds if prompt never fires", async () => {
    const session = makeSession({ hasIntegration: true })
    runStartupCommands(session, ["slow", "next"])

    await flushMicrotasks()
    expect(session.written).toEqual(["slow\r"])

    // Don't trigger prompt — let it timeout.
    jest.advanceTimersByTime(STARTUP_COMMAND_TIMEOUT_MS + 10)
    await flushMicrotasks()
    expect(session.written).toEqual(["slow\r", "next\r"])
  })

  it("cancel() stops further commands from executing", async () => {
    const session = makeSession({ hasIntegration: false })
    const runner = runStartupCommands(session, ["first", "second"])

    expect(session.written).toEqual(["first\r"])
    runner.cancel()

    jest.advanceTimersByTime(STARTUP_COMMAND_DELAY_MS + 10)
    await flushMicrotasks()
    // Second command should NOT have been written.
    expect(session.written).toEqual(["first\r"])
  })

  it("handles empty command list gracefully", async () => {
    const session = makeSession()
    runStartupCommands(session, [])
    await flushMicrotasks()
    expect(session.written).toEqual([])
  })

  it("handles single command without waiting", async () => {
    const session = makeSession({ hasIntegration: true })
    runStartupCommands(session, ["only-one"])
    await flushMicrotasks()
    expect(session.written).toEqual(["only-one\r"])
    // No prompt listener should be active for a single command.
    expect(session.promptCbs).toHaveLength(0)
  })

  it("waits properly between duplicate commands instead of matching indexOf (T16)", async () => {
    const session = makeSession({ hasIntegration: true })
    runStartupCommands(session, ["clear", "echo ready", "clear"])

    await flushMicrotasks()
    expect(session.written).toEqual(["clear\r"])

    session.triggerPrompt()
    await flushMicrotasks()
    expect(session.written).toEqual(["clear\r", "echo ready\r"])

    session.triggerPrompt()
    await flushMicrotasks()
    expect(session.written).toEqual(["clear\r", "echo ready\r", "clear\r"])
    // Final duplicate command is the last element, so it must not register another wait.
    expect(session.promptCbs).toHaveLength(0)
  })
})

describe("A21 attachProfileStartupCommands regressions", () => {
  it("waits for initial prompt_start before writing command 0 and aborts on timeout", async () => {
    jest.useFakeTimers()
    const listeners = new Set<(ev: { kind: string }) => void>()
    const written: string[] = []
    const fakeSession = {
      info: {
        id: "s-a21",
        integrationCapabilities: {
          osc633: true,
          commandStatus: true,
          cwdTracking: true,
          degradedReason: null,
        },
      },
      write: jest.fn(async (data: string) => {
        written.push(data)
      }),
      onIntegration: (cb: (ev: { kind: string }) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      onExit: () => () => undefined,
    }
    attachProfileStartupCommands(fakeSession as never, ["cmd1", "cmd2"])
    await Promise.resolve()
    // Must not write cmd1 before the initial prompt_start arrives.
    expect(written).toEqual([])
    for (const cb of [...listeners]) cb({ kind: "prompt_start" })
    await Promise.resolve()
    expect(written).toEqual(["cmd1\r"])
    // If cmd1 stays running past timeout, must abort instead of typing cmd2 into it.
    jest.advanceTimersByTime(STARTUP_COMMAND_TIMEOUT_MS + 50)
    await Promise.resolve()
    expect(written).toEqual(["cmd1\r"])
    jest.useRealTimers()
  })

  it("A21: aborts remaining startup commands when an async write rejects", async () => {
    jest.useFakeTimers()
    const written: string[] = []
    const session = {
      write: jest.fn(async (data: string) => {
        written.push(data)
        if (written.length === 1) throw new Error("not controller")
      }),
    }
    runStartupCommands(session, ["cmd1", "cmd2"])
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(STARTUP_COMMAND_DELAY_MS * 3)
    await Promise.resolve()
    expect(written).toEqual(["cmd1\r"])

    // Also verify through attachProfileStartupCommands (not swallowing session.write rejection).
    const listeners2 = new Set<(ev: { kind: string }) => void>()
    const written2: string[] = []
    const failingSession = {
      info: {
        id: "s-a21-fail",
        integrationCapabilities: {
          osc633: true,
          commandStatus: true,
          cwdTracking: true,
          degradedReason: null,
        },
      },
      write: jest.fn(async (data: string) => {
        written2.push(data)
        throw new Error("write denied")
      }),
      onIntegration: (cb: (ev: { kind: string }) => void) => {
        listeners2.add(cb)
        return () => listeners2.delete(cb)
      },
      onExit: () => () => undefined,
    }
    attachProfileStartupCommands(failingSession as never, ["first", "second"])
    for (const cb of [...listeners2]) cb({ kind: "prompt_start" })
    await Promise.resolve()
    await Promise.resolve()
    for (const cb of [...listeners2]) cb({ kind: "prompt_start" })
    await Promise.resolve()
    expect(written2).toEqual(["first\r"])

    // A21: if the shell already emitted initial prompt_start before subscription
    // (isAtPrompt === true), commands[0] runs immediately without a 5s timeout drop.
    const written3: string[] = []
    const fastShellSession = {
      info: {
        id: "s-a21-fast",
        integrationCapabilities: {
          osc633: true,
          commandStatus: true,
          cwdTracking: true,
          degradedReason: null,
        },
      },
      hasSeenPromptStart: true,
      isAtPrompt: true,
      write: jest.fn(async (data: string) => {
        written3.push(data)
      }),
      onIntegration: () => () => undefined,
      onExit: () => () => undefined,
    }
    attachProfileStartupCommands(fastShellSession as never, ["echo fast"])
    await Promise.resolve()
    expect(written3).toEqual(["echo fast\r"])
    jest.useRealTimers()
  })
})
