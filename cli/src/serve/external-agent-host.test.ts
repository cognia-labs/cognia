/** @jest-environment node */
import {
  getInstalledExternalAgentHost,
  type InstalledExternalAgentHost,
} from "@/lib/ai/agent/external/host/installed-host"
import {
  __resetSpawnPlacementsForTests,
  recordSpawnPlacementDecision,
  spawnedPlacementDigest,
} from "@/lib/sandbox/spawn-placement-registry"
import type { SandboxPlacement } from "@cognia/plugin-contract/types/sandbox/environment-spec"
import {
  createServeExternalAgentHost,
  installServeExternalAgentHost,
  type ServerProcessPlane,
} from "./external-agent-host"

const BOX = {
  kind: "container",
  spec: { specDigest: "digest-1", projectId: "p1" },
} as unknown as SandboxPlacement

type Handler = (payload: unknown) => void

/** A process plane that remembers its calls and lets a test speak for it. */
function plane() {
  const handlers = new Map<string, Set<Handler>>()
  return {
    invoke: jest.fn(async (_name: string, args: Record<string, unknown>) =>
      args.config ? (args.config as { id: string }).id : undefined
    ),
    on(event: string, handler: Handler) {
      const known = handlers.get(event) ?? new Set<Handler>()
      handlers.set(event, known.add(handler))
      return () => void known.delete(handler)
    },
    emit: (event: string, payload: unknown) => handlers.get(event)?.forEach((h) => h(payload)),
  }
}

function setUp() {
  const own = plane()
  const remote = plane()
  let subscribed: Promise<void> = Promise.resolve()
  const local = {
    kind: "cli",
    process: {
      invoke: own.invoke,
      listen: async (event: string, handler: Handler) => own.on(event, handler),
    },
    terminals: {},
    hooks: {},
  } as unknown as InstalledExternalAgentHost
  const server = {
    call: remote.invoke,
    subscribe: remote.on,
    whenSubscribed: () => subscribed,
  } as unknown as ServerProcessPlane
  return {
    host: createServeExternalAgentHost(local, server),
    local,
    own,
    remote,
    holdSubscriptions(ready: Promise<void>) {
      subscribed = ready
    },
  }
}

const spawnOf = (id: string) => ({ config: { id, command: "pi", cwd: "/proj" } })

beforeEach(() => __resetSpawnPlacementsForTests())

describe("serve's external-agent host", () => {
  it("starts, writes to and stops a placed agent on the server", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)

    await expect(
      host.process.invoke("spawn_external_agent", spawnOf("pi:session-1"))
    ).resolves.toBe("pi:session-1")
    await host.process.invoke("send_to_external_agent", { agentId: "pi:session-1", message: "hi" })
    await host.process.invoke("get_external_agent_status", { agentId: "pi:session-1" })
    await host.process.invoke("kill_external_agent", { agentId: "pi:session-1" })

    expect(remote.invoke.mock.calls).toEqual([
      [
        "spawn_external_agent",
        { config: { ...spawnOf("pi:session-1").config, sandbox: BOX }, origin: "derived" },
      ],
      ["send_to_external_agent", { agentId: "pi:session-1", message: "hi" }],
      ["get_external_agent_status", { agentId: "pi:session-1" }],
      ["kill_external_agent", { agentId: "pi:session-1" }],
    ])
    expect(own.invoke).not.toHaveBeenCalled()
    // What the next turn compares, or the agent would restart on each one.
    expect(spawnedPlacementDigest("pi")).not.toBeNull()
  })

  it("knows nothing of what a placed agent left running, and asks here for any other", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    await host.process.invoke("spawn_external_agent", spawnOf("pi:session-1"))

    const ask = (agentId: string) => host.process.invoke("external_agent_processes", { agentId })
    await expect(ask("pi")).resolves.toBeNull()
    expect(own.invoke).not.toHaveBeenCalled()
    own.invoke.mockResolvedValueOnce(["7@1"] as never)
    await expect(ask("codex")).resolves.toEqual(["7@1"])
    expect(remote.invoke).toHaveBeenCalledTimes(1)
  })

  it("keeps every other agent in this process", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    recordSpawnPlacementDecision("codex", "/proj", null)

    const spawn = spawnOf("codex")
    await host.process.invoke("spawn_external_agent", spawn)
    await host.process.invoke("send_to_external_agent", { agentId: "codex", message: "hi" })
    await host.process.invoke("check_command_exists", { command: "codex" })

    expect(own.invoke.mock.calls).toEqual([
      ["spawn_external_agent", spawn],
      ["send_to_external_agent", { agentId: "codex", message: "hi" }],
      ["check_command_exists", { command: "codex" }],
    ])
    expect(remote.invoke).not.toHaveBeenCalled()
  })

  it("follows an agent that leaves its sandbox", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    await host.process.invoke("spawn_external_agent", spawnOf("pi"))
    recordSpawnPlacementDecision("pi", "/proj", null)
    await host.process.invoke("spawn_external_agent", spawnOf("pi"))
    await host.process.invoke("kill_external_agent", { agentId: "pi" })

    expect(remote.invoke).toHaveBeenCalledTimes(1)
    expect(own.invoke).toHaveBeenLastCalledWith("kill_external_agent", { agentId: "pi" })
  })

  it("stops a placed agent on the server although its start failed here", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    remote.invoke.mockRejectedValueOnce(new Error("request timed out"))
    await expect(host.process.invoke("spawn_external_agent", spawnOf("pi"))).rejects.toThrow(
      "timed out"
    )
    await host.process.invoke("kill_external_agent", { agentId: "pi" })
    expect(remote.invoke).toHaveBeenLastCalledWith("kill_external_agent", { agentId: "pi" })
    expect(own.invoke).not.toHaveBeenCalled()
  })

  it("delivers its own processes' events and the server's for what it placed there", async () => {
    const { host, own, remote } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    const seen: unknown[] = []
    const off = await host.process.listen("external-agent://stdout", (payload) =>
      seen.push(payload)
    )
    await host.process.invoke("spawn_external_agent", spawnOf("pi"))

    own.emit("external-agent://stdout", { agentId: "codex", data: "own" })
    remote.emit("external-agent://stdout", { agentId: "pi", data: "placed" })
    remote.emit("external-agent://stdout", { agentId: "a-device-started-it", data: "foreign" })
    off()
    own.emit("external-agent://stdout", { agentId: "codex", data: "late" })
    remote.emit("external-agent://stdout", { agentId: "pi", data: "late" })

    expect(seen).toEqual([
      { agentId: "codex", data: "own" },
      { agentId: "pi", data: "placed" },
    ])
  })

  it("starts a placed agent only once the server delivers its output", async () => {
    const { host, own, remote, holdSubscriptions } = setUp()
    recordSpawnPlacementDecision("pi", "/proj", BOX)
    let ready = () => {}
    holdSubscriptions(new Promise((resolve) => (ready = resolve)))
    await host.process.listen("external-agent://stdout", () => {})

    const placed = host.process.invoke("spawn_external_agent", spawnOf("pi"))
    await host.process.invoke("spawn_external_agent", spawnOf("codex"))
    expect(own.invoke).toHaveBeenCalledTimes(1)
    expect(remote.invoke).not.toHaveBeenCalled()

    ready()
    await placed
    expect(remote.invoke).toHaveBeenCalledTimes(1)
  })

  it("keeps the CLI's terminals and hooks, and installs over the control plane", async () => {
    const { host, local } = setUp()
    expect(host.terminals).toBe(local.terminals)
    expect(host.hooks).toBe(local.hooks)

    const uninstall = await installServeExternalAgentHost({
      call: jest.fn(),
      subscribe: jest.fn(),
      whenSubscribed: jest.fn(),
    })
    expect(getInstalledExternalAgentHost()?.kind).toBe("serve")
    uninstall()
    expect(getInstalledExternalAgentHost()).toBeNull()
  })
})
