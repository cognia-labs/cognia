import { recordPluginApiAudit } from "./interface-catalog"
import { PluginApiPolicyError, withGovernedPluginContext } from "./governed-context"
import { detectPlatform, isCliHost } from "@/lib/platform/detect"

jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: jest.fn(() => "web"),
  isCliHost: jest.fn(() => false),
}))

jest.mock("./interface-catalog", () => {
  const actual = jest.requireActual("./interface-catalog")
  return { ...actual, recordPluginApiAudit: jest.fn() }
})

const audit = jest.mocked(recordPluginApiAudit)

describe("withGovernedPluginContext", () => {
  beforeEach(() => {
    audit.mockClear()
    jest.mocked(detectPlatform).mockReturnValue("web")
    jest.mocked(isCliHost).mockReturnValue(false)
  })

  it.each(["web", "mobile", "headless"] as const)(
    "rejects desktop-only methods on the detected %s host before invocation",
    (platform) => {
      jest.mocked(detectPlatform).mockReturnValue(platform)
      const getAvailability = jest.fn()
      const context = withGovernedPluginContext(
        { recorder: { getAvailability } },
        { pluginId: "demo", hasPermission: () => true }
      )

      expect(() => context.recorder.getAvailability()).toThrow(
        'cannot call "recorder.getAvailability": platform'
      )
      expect(getAvailability).not.toHaveBeenCalled()
    }
  )

  it("classifies the standalone CLI as a headless host", () => {
    jest.mocked(isCliHost).mockReturnValue(true)
    const context = withGovernedPluginContext(
      { recorder: { getAvailability: jest.fn() } },
      { pluginId: "demo", hasPermission: () => true }
    )

    expect(() => context.recorder.getAvailability()).toThrow(
      'cannot call "recorder.getAvailability": platform'
    )
  })

  it("maps Tauri to the desktop contract platform", () => {
    jest.mocked(detectPlatform).mockReturnValue("tauri")
    const context = withGovernedPluginContext(
      { recorder: { getAvailability: () => "ready" } },
      { pluginId: "demo", hasPermission: () => true }
    )

    expect(context.recorder.getAvailability()).toBe("ready")
  })

  it.each([
    ["files", "save"],
    ["skills", "invokeBuiltIn"],
    ["plans", "listAll"],
    ["hooks", "listOwn"],
  ])("allows the implemented %s.%s API through the catalog", (namespace, method) => {
    const implementation = jest.fn(() => "called")
    const context = withGovernedPluginContext(
      { [namespace]: { [method]: implementation } },
      { pluginId: "demo", hasPermission: () => true }
    )

    expect(context[namespace][method]()).toBe("called")
    expect(implementation).toHaveBeenCalledTimes(1)
  })

  it("preserves results and audits metadata for nested catalog methods", async () => {
    const context = withGovernedPluginContext(
      { session: { listSessions: async () => ["session"] } },
      { pluginId: "demo", hasPermission: () => true }
    )

    await expect(context.session.listSessions()).resolves.toEqual(["session"])
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "demo",
        methodId: "session.listSessions",
        outcome: "allowed",
      })
    )
    expect(audit.mock.calls[0][0]).not.toHaveProperty("args")
  })

  it("audits the final async iterator outcome and preserves generator methods", async () => {
    const context = withGovernedPluginContext(
      {
        events: {
          ipc: {
            callStream: async function* () {
              yield "chunk"
              throw new RangeError("private")
            },
          },
        },
      },
      { pluginId: "demo", hasPermission: () => true }
    )
    const stream = context.events.ipc.callStream()
    expect(audit).not.toHaveBeenCalled()
    await expect(stream.next()).resolves.toMatchObject({ value: "chunk" })
    expect(audit).not.toHaveBeenCalled()
    await expect(stream.next()).rejects.toThrow("private")
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "error", errorCode: "RangeError" })
    )
    await stream.next()
    expect(audit).toHaveBeenCalledTimes(1)
  })

  it("audits successful consumption and preserves other handle properties", async () => {
    const context = withGovernedPluginContext(
      {
        agent: {
          runStreamed: () => ({
            agentId: "agent",
            async *[Symbol.asyncIterator]() {
              yield 1
            },
          }),
        },
      },
      { pluginId: "demo", hasPermission: () => true }
    )
    const stream = context.agent.runStreamed()
    expect(stream.agentId).toBe("agent")
    expect(audit).not.toHaveBeenCalled()
    const values = []
    for await (const value of stream) values.push(value)
    expect(values).toEqual([1])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "allowed" }))
  })

  it("preserves an agent handle's identity and audits its terminal result without iteration", async () => {
    const run = {
      result: Promise.reject(new RangeError("private")),
      async *[Symbol.asyncIterator]() {
        yield 1
      },
    }
    const context = withGovernedPluginContext(
      { agent: { runStreamed: () => run } },
      { pluginId: "demo", hasPermission: () => true }
    )
    const handle = context.agent.runStreamed()
    expect(audit).not.toHaveBeenCalled()
    await expect(handle.result).rejects.toThrow("private")
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "error", errorCode: "RangeError" })
    )
    expect(handle).toBe(run)
  })

  it("keeps shadow permission decisions behavior-compatible and actively enforces auth", () => {
    const fn = jest.fn(() => "ok")
    const shadowCtx = withGovernedPluginContext(
      { agent: { run: fn } },
      { pluginId: "demo", hasPermission: () => false }
    )

    expect(shadowCtx.agent.run()).toBe("ok")
    expect(fn).toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        methodId: "agent.run",
        outcome: "denied",
        errorCode: "SHADOW_PERMISSION",
      })
    )

    // `auth` is now actively enforced at the catalog boundary.
    const authCtx = withGovernedPluginContext(
      { auth: { registerProvider: jest.fn(() => "blocked") } },
      { pluginId: "demo", hasPermission: () => false }
    )
    expect(() => authCtx.auth.registerProvider()).toThrow(PluginApiPolicyError)
  })

  it("fails closed for methods missing from the catalog", () => {
    const context = withGovernedPluginContext(
      { session: { futureMethod: () => "unsafe" } },
      { pluginId: "demo", hasPermission: () => true }
    )

    expect(() => context.session.futureMethod()).toThrow(PluginApiPolicyError)
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ methodId: "session.futureMethod", outcome: "denied" })
    )
  })

  it("enforces catalog timeoutMs on async methods", async () => {
    jest.useFakeTimers()
    try {
      const context = withGovernedPluginContext(
        { nodeRuntime: { status: () => new Promise(() => {}) } },
        { pluginId: "demo", platform: "desktop", hasPermission: () => true }
      )
      const pending = context.nodeRuntime.status()
      jest.advanceTimersByTime(40_000)
      await expect(pending).rejects.toThrow("timed out after 40000ms")
    } finally {
      jest.useRealTimers()
    }
  })

  it("preserves class instances instead of proxying their methods", () => {
    class HostHandle {
      close() {}
    }
    const handle = new HostHandle()
    const context = withGovernedPluginContext(
      { capabilities: { handle } },
      { pluginId: "demo", hasPermission: () => true }
    )

    expect(context.capabilities.handle).toBe(handle)
  })
})

describe("new namespace policy refusals", () => {
  it.each(["files.save", "skills.invokeBuiltIn", "plans.create"])(
    "denies %s without its permission before invoking host code",
    (id) => {
      const [namespace, method] = id.split(".")
      const implementation = jest.fn()
      const context = withGovernedPluginContext(
        { [namespace]: { [method]: implementation } },
        {
          pluginId: "unprivileged",
          platform: "web",
          hasPermission: () => false,
        }
      )
      expect(() => context[namespace][method]()).toThrow("permission")
      expect(implementation).not.toHaveBeenCalled()
    }
  )
  it.each(["files.save", "skills.invokeBuiltIn", "plans.create"])(
    "denies the frontend-only %s on Python",
    (id) => {
      const [namespace, method] = id.split(".")
      const implementation = jest.fn()
      const context = withGovernedPluginContext(
        { [namespace]: { [method]: implementation } },
        {
          pluginId: "python",
          runtime: "python",
          platform: "desktop",
          hasPermission: () => true,
        }
      )
      expect(() => context[namespace][method]()).toThrow("runtime")
      expect(implementation).not.toHaveBeenCalled()
    }
  )
  it("denies file dialogs on headless hosts", () => {
    const implementation = jest.fn()
    const context = withGovernedPluginContext(
      { files: { save: implementation } },
      {
        pluginId: "headless",
        platform: "headless",
        hasPermission: () => true,
      }
    )
    expect(() => context.files.save()).toThrow("platform")
    expect(implementation).not.toHaveBeenCalled()
  })
})
