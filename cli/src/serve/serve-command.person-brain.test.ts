/** @jest-environment node */
import {
  getInstalledExternalAgentHost,
  installExternalAgentHost,
  type InstalledExternalAgentHost,
} from "@/lib/ai/agent/external/host/installed-host"
import {
  loadBrainRuntimeDependencies,
  prepareOperatorBridgeServices,
  startupRequestGate,
  uninstallCliExternalAgentHostIfPresent,
} from "./serve-command"

function stubHost(kind: string): InstalledExternalAgentHost {
  return {
    kind,
    process: {} as InstalledExternalAgentHost["process"],
    terminals: {} as InstalledExternalAgentHost["terminals"],
    hooks: {} as InstalledExternalAgentHost["hooks"],
  }
}

describe("uninstallCliExternalAgentHostIfPresent", () => {
  it("skips loading host-branch when no external-agent host is installed", async () => {
    expect(getInstalledExternalAgentHost()).toBeNull()
    const loadHostBranch = jest.fn(async () => ({
      uninstallCliExternalAgentHost: jest.fn(),
    }))
    await expect(uninstallCliExternalAgentHostIfPresent(loadHostBranch)).resolves.toBe(false)
    expect(loadHostBranch).not.toHaveBeenCalled()
  })

  it("loads host-branch and uninstalls when a cli external-agent host is installed", async () => {
    const uninstall = installExternalAgentHost(stubHost("cli"))
    try {
      const uninstallSpy = jest.fn(() => uninstall())
      const loadHostBranch = jest.fn(async () => ({
        uninstallCliExternalAgentHost: uninstallSpy,
      }))
      await expect(uninstallCliExternalAgentHostIfPresent(loadHostBranch)).resolves.toBe(true)
      expect(loadHostBranch).toHaveBeenCalledTimes(1)
      expect(uninstallSpy).toHaveBeenCalledTimes(1)
      expect(getInstalledExternalAgentHost()).toBeNull()
    } finally {
      uninstall()
    }
  })

  it("leaves non-cli installed hosts untouched without loading host-branch", async () => {
    const uninstall = installExternalAgentHost(stubHost("person-sandbox"))
    try {
      const loadHostBranch = jest.fn(async () => ({
        uninstallCliExternalAgentHost: jest.fn(),
      }))
      await expect(uninstallCliExternalAgentHostIfPresent(loadHostBranch)).resolves.toBe(false)
      expect(loadHostBranch).not.toHaveBeenCalled()
      expect(getInstalledExternalAgentHost()?.kind).toBe("person-sandbox")
    } finally {
      uninstall()
    }
  })
})

describe("startupRequestGate", () => {
  it("lets one slow answer take all the time left, and the whole start no more than that", async () => {
    let clock = 0
    const answers = [300, 0, 5_000]
    const settleRequests = jest.fn(async (maxMs: number) => {
      clock += Math.min(maxMs, answers.shift() ?? 0)
    })
    const settle = startupRequestGate({ settleRequests }, () => clock)
    for (let i = 0; i < 6; i += 1) await settle()
    expect(settleRequests.mock.calls).toEqual([[1_000], [700], [700]])
    expect(clock).toBe(1_000)
  })
})

describe("person-brain profile service helpers", () => {
  it("prepareOperatorBridgeServices returns inert defaults on person-brain", async () => {
    const services = await prepareOperatorBridgeServices({
      personBrain: true,
      env: { NODE_ENV: "test" },
      transport: {} as never,
      bridgeRef: { current: null },
      out: { write: jest.fn(), error: jest.fn(), json: jest.fn() },
    })
    expect(services.workerPool).toBeNull()
    expect(services.workerHandlers).toEqual({})
    expect(services.startup).toBeNull()
    const uninstall = await services.installWorkerRuntime()
    expect(() => uninstall()).not.toThrow()
  })

  it("loadBrainRuntimeDependencies returns an empty message resolver and omits operator deps on person-brain", async () => {
    const deps = await loadBrainRuntimeDependencies({
      personBrain: true,
      locale: "en",
      cliHome: "/tmp/cli-home",
      home: "/tmp/serve-home",
      localAccountId: "acct-1",
      env: { NODE_ENV: "test" },
      person: () => null,
      backupInstallationId: undefined,
      backupFailure: undefined,
    })
    expect(deps.resolveMessage("issues.title")).toBe("issues.title")
    expect(deps.backupFilesystem).toBeUndefined()
    expect(deps.accountSync).toBeUndefined()
    expect(deps.pluginRuntime).toBeUndefined()
  })
})
