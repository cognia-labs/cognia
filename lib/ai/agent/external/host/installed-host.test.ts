/** @jest-environment node */
import {
  getInstalledExternalAgentHost,
  installExternalAgentHost,
  type InstalledExternalAgentHost,
} from "./installed-host"

function host(kind: string): InstalledExternalAgentHost {
  return {
    kind,
    process: {} as InstalledExternalAgentHost["process"],
    terminals: {} as InstalledExternalAgentHost["terminals"],
    hooks: { run: async () => null, managedEvents: async () => [], pluginHooks: null },
  }
}

describe("installed external-agent host", () => {
  afterEach(() => {
    // Every test uninstalls what it installed; nothing may leak into the next.
    expect(getInstalledExternalAgentHost()).toBeNull()
  })

  it("is absent in the app, which uses its own transports", () => {
    expect(getInstalledExternalAgentHost()).toBeNull()
  })

  it("preserves a Host's optional group probe separately from leader liveness", async () => {
    const cli = host("group-aware")
    cli.terminals.isRunning = async () => false
    cli.terminals.isGroupRunning = async () => true
    cli.terminals.listForStopProof = async () => ["released-group"]
    const uninstall = installExternalAgentHost(cli)
    try {
      await expect(getInstalledExternalAgentHost()?.terminals.isRunning("terminal")).resolves.toBe(
        false
      )
      await expect(
        getInstalledExternalAgentHost()?.terminals.isGroupRunning?.("terminal")
      ).resolves.toBe(true)
      await expect(
        getInstalledExternalAgentHost()?.terminals.listForStopProof?.()
      ).resolves.toEqual(["released-group"])
    } finally {
      uninstall()
    }
  })

  it("installs, is idempotent for the same host, and uninstalls", () => {
    const cli = host("cli")
    const uninstall = installExternalAgentHost(cli)
    expect(getInstalledExternalAgentHost()).toBe(cli)
    const again = installExternalAgentHost(cli)
    expect(getInstalledExternalAgentHost()).toBe(cli)
    again()
    expect(getInstalledExternalAgentHost()).toBeNull()
    uninstall()
  })

  it("refuses a second host, which would split the process table", () => {
    const uninstall = installExternalAgentHost(host("cli"))
    try {
      expect(() => installExternalAgentHost(host("other"))).toThrow(
        /external-agent host \(cli\) is already installed/
      )
      expect(getInstalledExternalAgentHost()?.kind).toBe("cli")
    } finally {
      uninstall()
    }
  })

  it("leaves a newer host in place when a stale uninstall runs", () => {
    const first = host("first")
    const uninstallFirst = installExternalAgentHost(first)
    uninstallFirst()
    const second = host("second")
    const uninstallSecond = installExternalAgentHost(second)
    uninstallFirst()
    expect(getInstalledExternalAgentHost()).toBe(second)
    uninstallSecond()
  })
})

it("R2: an installed Host preserves the optional producer context on plugin hooks", () => {
  const cli = host("producer-context")
  const tool = jest.fn()
  const permission = jest.fn()
  cli.hooks.pluginHooks = {
    dispatchExternalAgentToolCall: tool,
    dispatchExternalAgentPermissionRequest: permission,
  }
  const uninstall = installExternalAgentHost(cli)
  const execution = { executionRunId: "private-producer" }
  try {
    getInstalledExternalAgentHost()!.hooks.pluginHooks!.dispatchExternalAgentToolCall(
      "a",
      "s",
      "Read",
      {},
      execution
    )
    getInstalledExternalAgentHost()!.hooks.pluginHooks!.dispatchExternalAgentPermissionRequest(
      "a",
      "s",
      "Read",
      "private reason",
      execution
    )
    expect(tool).toHaveBeenCalledWith("a", "s", "Read", {}, execution)
    expect(permission).toHaveBeenCalledWith("a", "s", "Read", "private reason", execution)
  } finally {
    uninstall()
  }
})
