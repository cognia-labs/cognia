import type { ExternalAgentConfig } from "@cognia/agent-contracts/external-agent"

import {
  abandonedCredentialSlots,
  connectionSideOf,
  exclusiveConnection,
  mergeConnection,
} from "./connection"

const config = (over: Partial<ExternalAgentConfig>): ExternalAgentConfig => ({
  id: "a",
  name: "A",
  protocol: "opencode",
  transport: "sse",
  enabled: true,
  ...over,
})

const remoteV1 = config({
  network: { endpoint: "https://remote.example", headers: { "x-team": "a" } },
  metadata: {
    preset: "opencode-server",
    autoSpawnServer: false,
    port: 9000,
    hostname: "remote.example",
    serverUsername: "ops",
    model: "a/b",
  },
})
const localV1 = config({
  process: { command: "opencode", args: ["--print-logs"], env: { A: "1" }, cwd: "/repo" },
  metadata: { preset: "opencode-server", autoSpawnServer: true, port: 4500, hostname: "0.0.0.0" },
})

describe("connectionSideOf", () => {
  it.each([
    ["a stdio agent", config({ protocol: "acp", transport: "stdio" }), "local"],
    ["a network agent", config({ protocol: "acp", transport: "http" }), "remote"],
    ["OpenCode started by Cognia", localV1, "local"],
    ["OpenCode at an address", remoteV1, "remote"],
    [
      // The damage EA05 describes: moved to local, old address still there.
      "OpenCode started by Cognia with an address left over",
      { ...localV1, network: remoteV1.network },
      "local",
    ],
    [
      "an address typed over a preset that starts a server",
      config({ network: { endpoint: "http://h" }, metadata: { autoSpawnServer: true } }),
      "remote",
    ],
    ["an OpenCode row with only a command", config({ process: { command: "opencode" } }), "local"],
    [
      "OpenCode V2 without an address",
      config({ protocol: "opencode-v2", network: { endpoint: " " } }),
      "local",
    ],
    [
      "OpenCode V2 at an address",
      config({ protocol: "opencode-v2", network: { endpoint: "http://h" } }),
      "remote",
    ],
    [
      "Crush launched here",
      config({ protocol: "crush-http", transport: "http", process: { command: "crush" } }),
      "local",
    ],
    [
      "Crush at an address, which its adapter prefers",
      config({
        protocol: "crush-http",
        transport: "http",
        process: { command: "crush" },
        network: { endpoint: "http://127.0.0.1:1" },
      }),
      "remote",
    ],
    [
      "a plugin protocol",
      config({ protocol: "vendor:x" as ExternalAgentConfig["protocol"], transport: "stdio" }),
      null,
    ],
  ] as const)("reads %s", (_label, input, side) => {
    expect(connectionSideOf(input as ExternalAgentConfig)).toBe(side)
  })
})

describe("exclusiveConnection", () => {
  it("drops the address a locally started service still carries", () => {
    const damaged = { ...localV1, network: remoteV1.network }
    expect(exclusiveConnection(damaged)).toEqual(localV1)
  })

  // The environment carries the launch profile of an isolated run, remote or not.
  it("drops the launch of a remote agent but keeps its directory and environment", () => {
    const damaged = { ...remoteV1, process: localV1.process }
    const kept = exclusiveConnection(damaged)
    expect(kept.process).toEqual({ command: "", args: [], cwd: "/repo", env: { A: "1" } })
    expect(kept.metadata).not.toHaveProperty("port")
    expect(kept.metadata).not.toHaveProperty("hostname")
    expect(exclusiveConnection(kept)).toBe(kept)
  })

  it("drops a remote agent's process when only the launch was in it", () => {
    const damaged = { ...remoteV1, process: { command: "opencode", args: ["serve"], env: {} } }
    expect(exclusiveConnection(damaged)).not.toHaveProperty("process")
  })

  it("keeps the port and hostname that are the only address", () => {
    const byPort = config({ metadata: { autoSpawnServer: false, port: 5000, hostname: "h" } })
    expect(exclusiveConnection(byPort)).toBe(byPort)
  })

  it("returns the same object when there is nothing to drop", () => {
    expect(exclusiveConnection(localV1)).toBe(localV1)
    const v2 = config({
      protocol: "opencode-v2",
      process: { command: "", cwd: "/repo" },
      network: { endpoint: "", apiKey: "k" },
    })
    expect(exclusiveConnection(v2)).toBe(v2)
    const plugin = config({
      protocol: "vendor:x" as ExternalAgentConfig["protocol"],
      transport: "stdio",
      process: { command: "x" },
      network: { endpoint: "http://h" },
    })
    expect(exclusiveConnection(plugin)).toBe(plugin)
  })
})

describe("mergeConnection", () => {
  it("replaces the whole part when a remote server becomes a local one", () => {
    const merged = mergeConnection(remoteV1, {
      process: { command: "opencode", args: [] },
      metadata: { autoSpawnServer: true },
    })
    expect(merged.network).toBeUndefined()
    expect(merged.process).toEqual({ command: "opencode", args: [] })
    expect(merged.metadata).toEqual({
      preset: "opencode-server",
      autoSpawnServer: true,
      model: "a/b",
    })
  })

  it("replaces the whole part when a local server becomes a remote one", () => {
    const merged = mergeConnection(localV1, {
      network: { endpoint: "https://remote.example" },
      metadata: { autoSpawnServer: false, serverUsername: "ops" },
    })
    expect(merged.process).toBeUndefined()
    expect(merged.network).toEqual({ endpoint: "https://remote.example" })
    expect(merged.metadata).toEqual({
      preset: "opencode-server",
      autoSpawnServer: false,
      serverUsername: "ops",
    })
  })

  it("moves a stdio agent to a network transport and back", () => {
    const stdio = config({ protocol: "acp", transport: "stdio", process: { command: "x" } })
    const remote = mergeConnection(stdio, {
      transport: "http",
      network: { endpoint: "http://h" },
    })
    expect(remote).toMatchObject({ process: undefined, network: { endpoint: "http://h" } })
    const back = mergeConnection(remote, { transport: "stdio", process: { command: "y" } })
    expect(back.network).toBeUndefined()
    expect(back.process).toEqual({ command: "y" })
  })

  it("takes a command as the move for a service that would rather use its address", () => {
    const remote = config({
      protocol: "crush-http",
      transport: "http",
      network: { endpoint: "http://127.0.0.1:1" },
    })
    const merged = mergeConnection(remote, { process: { command: "crush", args: ["server"] } })
    expect(merged.network).toBeUndefined()
    expect(merged.process).toEqual({ command: "crush", args: ["server"] })
  })

  it("merges field by field while the side stays the same", () => {
    const merged = mergeConnection(localV1, { process: { args: ["--x"] }, metadata: { port: 1 } })
    expect(merged.process).toEqual({ ...localV1.process, args: ["--x"] })
    expect(merged.metadata).toMatchObject({ port: 1, hostname: "0.0.0.0" })
  })

  it("removes a metadata key the edit sends as null", () => {
    const merged = mergeConnection(localV1, { metadata: { port: null, hostname: null } })
    expect(merged.metadata).toEqual({ preset: "opencode-server", autoSpawnServer: true })
  })
})

describe("abandonedCredentialSlots", () => {
  it("gives up every secret of the side that was left", () => {
    expect(abandonedCredentialSlots(remoteV1, localV1)).toEqual([
      "apiKey",
      "bearerToken",
      "headers",
      "proxyAuth",
      "serverPassword",
    ])
    expect(abandonedCredentialSlots(localV1, remoteV1)).toContain("processEnv")
    expect(abandonedCredentialSlots(localV1, localV1)).toEqual([])
  })
})
