import {
  COMMIT_AGENT_TIMEOUT_MS,
  CommitAgentAbortedError,
  CommitAgentFailedError,
  commitMessageTarget,
  decideCommitAgentPermission,
  runCommitMessageAgent,
  type CommitAgentDeps,
} from "./ai-commit-agent"
import type {
  AcpPermissionRequest,
  ExternalAgentEvent,
  ExternalAgentResult,
} from "@cognia/plugin-contract/types/agent/external-agent"

function result(overrides: Partial<ExternalAgentResult> = {}): ExternalAgentResult {
  return {
    success: true,
    sessionId: "s1",
    finalResponse: "<commit-message>feat: x</commit-message>",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 10,
    ...overrides,
  }
}

function delta(text: string, sessionId = "s1"): ExternalAgentEvent {
  return {
    type: "message_delta",
    sessionId,
    timestamp: new Date(0),
    delta: { type: "text", text },
  } as ExternalAgentEvent
}

function deps(overrides: Partial<CommitAgentDeps> = {}): CommitAgentDeps {
  let n = 0
  return {
    executeExternal: jest.fn().mockResolvedValue(result()),
    executeHost: jest.fn().mockResolvedValue(result()),
    newId: () => `id${++n}`,
    ...overrides,
  }
}

const input = { prompt: "P", systemPrompt: "S" }
const host = {
  kind: "host",
  stamp: { configId: "c", revision: "r", lifecycleGeneration: 1 },
} as const

/** A Host run in flight, as `executeOnRemoteHostAgent` presents one. */
function hostRun(stop: () => Promise<void>) {
  let finish!: (value: ExternalAgentResult) => void
  let signal: AbortSignal | undefined
  const cancel = jest.fn(stop)
  const executeHost: CommitAgentDeps["executeHost"] = (_prompt, options) => {
    signal = options.signal
    options.onCancelHandle?.(cancel)
    return new Promise((resolve) => {
      finish = resolve
    })
  }
  return {
    executeHost,
    cancel,
    finish: (value: ExternalAgentResult) => finish(value),
    signal: () => signal,
  }
}

describe("commitMessageTarget", () => {
  it("routes a local external agent to the external lane", () => {
    expect(commitMessageTarget("agent", { kind: "external", agentId: "codex" })).toEqual({
      kind: "external",
      agentId: "codex",
    })
  })

  it("routes a host configuration with its admission stamp", () => {
    expect(
      commitMessageTarget(undefined, {
        kind: "host",
        configId: "c1",
        revision: "r2",
        lifecycleGeneration: 3,
        name: "Host Codex",
      })
    ).toEqual({ kind: "host", stamp: { configId: "c1", revision: "r2", lifecycleGeneration: 3 } })
  })

  it("uses the model for the built-in lane", () => {
    expect(commitMessageTarget("agent", { kind: "builtin", engine: "claude-agent-sdk" })).toEqual({
      kind: "model",
    })
  })

  it("uses the model whenever the source says so", () => {
    expect(commitMessageTarget("model", { kind: "external", agentId: "codex" })).toEqual({
      kind: "model",
    })
  })
})

describe("decideCommitAgentPermission", () => {
  const base = { id: "p1", toolInfo: { name: "tool" } } as unknown as AcpPermissionRequest

  it("allows a read once, with the allow option", () => {
    const decision = decideCommitAgentPermission({
      ...base,
      kind: "read",
      options: [
        { optionId: "a", name: "Allow", kind: "allow_once" },
        { optionId: "r", name: "Reject", kind: "reject_once" },
      ],
    })
    expect(decision).toEqual({ requestId: "p1", granted: true, scope: "once", optionId: "a" })
  })

  it.each(["edit", "execute", "delete", undefined])("refuses a %s request", (kind) => {
    const decision = decideCommitAgentPermission({
      ...base,
      requestId: "rq",
      kind: kind as AcpPermissionRequest["kind"],
      options: [{ optionId: "r", name: "Reject", kind: "reject_once" }],
    })
    expect(decision.granted).toBe(false)
    expect(decision.requestId).toBe("rq")
    expect(decision.optionId).toBe("r")
  })
})

describe("runCommitMessageAgent", () => {
  it("runs a local agent read-only, in a fresh session, inside the repository", async () => {
    const d = deps()
    const out = await runCommitMessageAgent(
      { kind: "external", agentId: "codex" },
      { ...input, workingDirectory: "/repo" },
      d
    )
    expect(out).toBe("<commit-message>feat: x</commit-message>")
    const [prompt, options] = (d.executeExternal as jest.Mock).mock.calls[0]
    expect(prompt).toBe("P")
    expect(options).toMatchObject({
      agentId: "codex",
      systemPrompt: "S",
      permissionMode: "plan",
      resetExternalSession: true,
      timeout: COMMIT_AGENT_TIMEOUT_MS,
      workingDirectory: "/repo",
    })
    const permission = await options.onPermissionRequest({
      id: "x",
      kind: "edit",
      toolInfo: { name: "write" },
    })
    expect(permission.granted).toBe(false)
  })

  it("omits the working directory for a repository it cannot open", async () => {
    const d = deps()
    await runCommitMessageAgent({ kind: "external", agentId: "codex" }, input, d)
    expect((d.executeExternal as jest.Mock).mock.calls[0][1]).not.toHaveProperty("workingDirectory")
  })

  it("streams text deltas as they arrive", async () => {
    const seen: string[] = []
    const d = deps({
      executeExternal: jest.fn(async (_prompt, options) => {
        options.onEvent?.(delta("feat"))
        options.onEvent?.(delta(": y"))
        return result({ finalResponse: "" })
      }),
    })
    const out = await runCommitMessageAgent(
      { kind: "external", agentId: "codex" },
      {
        ...input,
        onText: (text) => seen.push(text),
      },
      d
    )
    expect(seen).toEqual(["feat", "feat: y"])
    // An empty final answer falls back to what streamed.
    expect(out).toBe("feat: y")
  })

  it("runs a host configuration on a chat id of its own", async () => {
    const d = deps()
    await runCommitMessageAgent(host, input, d)
    const [, options] = (d.executeHost as jest.Mock).mock.calls[0]
    expect(options.stamp).toEqual({ configId: "c", revision: "r", lifecycleGeneration: 1 })
    expect(options.chatSessionId).toMatch(/^source-control:commit:/)
  })

  it("fails when the agent is unavailable", async () => {
    const d = deps({ executeExternal: jest.fn().mockResolvedValue(null) })
    await expect(
      runCommitMessageAgent({ kind: "external", agentId: "codex" }, input, d)
    ).rejects.toBeInstanceOf(CommitAgentFailedError)
  })

  it("fails with the agent's own error", async () => {
    const d = deps({
      executeExternal: jest.fn().mockResolvedValue(result({ success: false, error: "auth" })),
    })
    await expect(
      runCommitMessageAgent({ kind: "external", agentId: "codex" }, input, d)
    ).rejects.toThrow("auth")
  })

  it("cancels a local agent at once, also before it has opened a session", async () => {
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    const d = deps({
      executeExternal: jest.fn((_prompt, options) => {
        signal = options.signal
        return new Promise<ExternalAgentResult>(() => {})
      }),
    })
    const run = runCommitMessageAgent(
      { kind: "external", agentId: "codex" },
      { ...input, signal: controller.signal },
      d
    )
    controller.abort()
    await expect(run).rejects.toBeInstanceOf(CommitAgentAbortedError)
    expect(signal?.aborted).toBe(true)
  })

  // The executor drops a run whose signal fires before it was handed over, so
  // without the signal a cancelled request still reached the Host.
  it("gives the Host run its signal and stops it through its own handle", async () => {
    const controller = new AbortController()
    const running = hostRun(async () => undefined)
    const run = runCommitMessageAgent(
      host,
      { ...input, signal: controller.signal },
      deps({ executeHost: running.executeHost })
    )
    controller.abort()
    await expect(run).rejects.toBeInstanceOf(CommitAgentAbortedError)
    expect(running.signal()?.aborted).toBe(true)
    expect(running.cancel).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    "waits for interrupt delivery and preserves its failure (run settles: %s)",
    async (settles) => {
      const controller = new AbortController()
      let failCancel!: (error: Error) => void
      const cancellation = new Promise<void>((_resolve, reject) => {
        failCancel = reject
      })
      const running = hostRun(() => cancellation)
      let settled = false
      const run = runCommitMessageAgent(
        host,
        { ...input, signal: controller.signal },
        deps({ executeHost: running.executeHost })
      )
      void run.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      const error = Object.assign(new Error("offline"), { reason: "host-unreachable" })
      const failure = expect(run).rejects.toBe(error)
      void failure.catch(() => undefined)
      controller.abort()
      if (settles) running.finish(result({ success: false, error: "cancelled" }))
      await new Promise((resolve) => setImmediate(resolve))
      expect(settled).toBe(false)
      failCancel(error)
      await failure
    }
  )

  it("reports cancellation only after a successful interrupt acknowledgement", async () => {
    const controller = new AbortController()
    let confirm!: () => void
    const running = hostRun(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve
        })
    )
    const run = runCommitMessageAgent(
      host,
      { ...input, signal: controller.signal },
      deps({ executeHost: running.executeHost })
    )
    let settled = false
    void run.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const cancelled = expect(run).rejects.toBeInstanceOf(CommitAgentAbortedError)
    controller.abort()
    running.finish(result())
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    confirm()
    await cancelled
  })

  it("does not issue a stop after a Host run has already finished", async () => {
    const controller = new AbortController()
    const running = hostRun(async () => undefined)
    const run = runCommitMessageAgent(
      host,
      { ...input, signal: controller.signal },
      deps({ executeHost: running.executeHost })
    )
    running.finish(result())
    await run
    controller.abort()
    await Promise.resolve()
    expect(running.cancel).not.toHaveBeenCalled()
  })

  it("refuses to start when already cancelled", async () => {
    const controller = new AbortController()
    controller.abort()
    const d = deps()
    await expect(
      runCommitMessageAgent(
        { kind: "external", agentId: "codex" },
        { ...input, signal: controller.signal },
        d
      )
    ).rejects.toBeInstanceOf(CommitAgentAbortedError)
    expect(d.executeExternal).not.toHaveBeenCalled()
  })
})
