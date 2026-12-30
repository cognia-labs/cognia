/**
 * Covers the default dependency wiring of executeCliTool (no test
 * override): guard + broker + detect-cli + policy + Tauri invoke + Dexie
 * audit + invocation-root lookup all resolve through their real module
 * seams (mocked here at the module boundary).
 */

const binaryRequestMock = jest.fn(async () => ({ granted: true, remember: false }))
const brokerRequestMock = jest.fn(async () => true)
jest.mock("@/lib/plugin/security/consent-broker", () => ({
  getPluginConsentBroker: () => ({ request: brokerRequestMock, requestBinary: binaryRequestMock }),
}))

const detectCliMock = jest.fn(async () => ({
  available: true,
  version: "14.1.0",
  path: "C:/bin/rg.exe",
  error: null,
}))
jest.mock("@/lib/cli-bridge/detect-cli", () => ({
  detectCli: detectCliMock,
  satisfiesMinVersion: () => true,
}))

const evaluateCliBinaryMock = jest.fn(async () => ({
  allowed: true,
  requiresPrompt: false,
  reason: "trusted",
}))
jest.mock("./cli-binary-policy", () => ({
  evaluateCliBinary: evaluateCliBinaryMock,
}))

const invokeMock = jest.fn(async () => ({
  stdout: "found\n",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  truncated: false,
}))
jest.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}))

const auditAddMock = jest.fn(async () => undefined)
let mockDatabaseEpoch = 1
jest.mock("@/lib/db/schema", () => ({
  captureDatabaseScope: () => {
    const epoch = mockDatabaseEpoch
    return { isActive: () => mockDatabaseEpoch === epoch }
  },
  getDb: () => ({ automationAuditLog: { add: auditAddMock } }),
}))

import { openInvocationRoot } from "@/lib/plugin/core/invocation-root"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { executeCliTool } from "./execute-cli-tool"
import type { PluginCliToolDef } from "@cognia/plugin-contract/types/plugin/index"

const TOOL: PluginCliToolDef = {
  name: "ripgrep_search",
  description: "Search",
  parameters: { type: "object", properties: { pattern: { type: "string" } } },
  binary: { kind: "requires", name: "rg" },
  argv: [{ param: "pattern" }],
  cwd: { kind: "workspace" },
}

describe("executeCliTool default deps", () => {
  let checkWithConsentMock: jest.SpyInstance

  beforeEach(() => {
    const guard = getPermissionGuard()
    for (const pluginId of ["files", "ripgrep-tools"]) {
      guard.registerPlugin(pluginId, ["cli:execute"])
    }
    checkWithConsentMock = jest.spyOn(guard, "checkWithConsent")
    brokerRequestMock.mockClear()
    invokeMock.mockClear()
    detectCliMock.mockClear()
  })

  afterEach(() => {
    checkWithConsentMock.mockRestore()
    resetPermissionGuard()
  })

  const runFileSearch = () =>
    executeCliTool(
      "files",
      { ...TOOL, cwd: undefined },
      { pattern: "x" },
      { pluginPath: "/plugins/files", requiresBinaries: [{ name: "rg" }] }
    )

  it.each(["revoke", "forbid", "confirm"])(
    "does not dispatch after %s during binary resolution",
    async (change) => {
      const guard = getPermissionGuard()
      if (change === "confirm") guard.setTier("files", "cli:execute", "silent")
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      detectCliMock.mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        return { available: true, version: "14.1.0", path: "C:/bin/rg.exe", error: null }
      })
      const task = runFileSearch()
      await entered.promise
      if (change === "revoke") guard.revoke("files", "cli:execute")
      else guard.setTier("files", "cli:execute", change === "forbid" ? "forbid" : "confirm")
      release.resolve()
      await expect(task).rejects.toMatchObject({ code: "permission-denied" })
      expect(invokeMock).not.toHaveBeenCalled()
      expect(brokerRequestMock).toHaveBeenCalledTimes(change === "confirm" ? 0 : 1)
    }
  )

  it("does not probe a binary after the permission was revoked during confirmation", async () => {
    brokerRequestMock.mockImplementationOnce(async () => {
      getPermissionGuard().revoke("files", "cli:execute")
      return true
    })
    await expect(runFileSearch()).rejects.toMatchObject({ code: "permission-denied" })
    expect(detectCliMock).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("keeps a standing silent grant silent", async () => {
    getPermissionGuard().setTier("files", "cli:execute", "silent")
    await expect(runFileSearch()).resolves.toMatchObject({ output: "found" })
    expect(brokerRequestMock).not.toHaveBeenCalled()
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(
      getPermissionGuard().getAuditLog({
        pluginId: "files",
        permission: "cli:execute",
        action: "check",
      })
    ).toHaveLength(1)
  })

  it("rejects an expired silent grant after binary resolution", async () => {
    const guard = getPermissionGuard()
    guard.setTier("files", "cli:execute", "silent")
    const clock = jest.spyOn(Date, "now").mockReturnValue(1000)
    try {
      guard.grant("files", "cli:execute", { expiresIn: 100 })
      detectCliMock.mockImplementationOnce(async () => {
        clock.mockReturnValue(1200)
        return { available: true, version: "14.1.0", path: "C:/bin/rg.exe", error: null }
      })
      await expect(runFileSearch()).rejects.toMatchObject({ code: "permission-denied" })
      expect(invokeMock).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it("honors revocation while the bundled binary prompt is being answered", async () => {
    evaluateCliBinaryMock.mockResolvedValueOnce({
      allowed: false,
      requiresPrompt: true,
      reason: "review binary",
    })
    binaryRequestMock.mockImplementationOnce(async () => {
      getPermissionGuard().revoke("files", "cli:execute")
      return { granted: true, remember: false }
    })
    await expect(
      executeCliTool(
        "files",
        { ...TOOL, cwd: undefined, binary: { kind: "plugin-dir", relPath: "bin/tool" } },
        { pattern: "x" },
        { pluginPath: "/plugins/files", requiresBinaries: [] }
      )
    ).rejects.toMatchObject({ code: "permission-denied" })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("never prompts for an already revoked confirm permission", async () => {
    getPermissionGuard().revoke("files", "cli:execute")
    await expect(runFileSearch()).rejects.toMatchObject({ code: "permission-denied" })
    expect(brokerRequestMock).not.toHaveBeenCalled()
    expect(detectCliMock).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("wires guard, detect, invoke, audit, and the invocation root", async () => {
    const close = openInvocationRoot("call-1", async () => "C:/work/repo")
    const result = await executeCliTool(
      "ripgrep-tools",
      TOOL,
      { pattern: "x" },
      {
        pluginPath: "C:/plugins/rg",
        requiresBinaries: [{ name: "rg" }],
        invocationId: "call-1",
      }
    )
    close()
    expect(result.output).toBe("found")
    expect(brokerRequestMock).toHaveBeenCalledTimes(1)
    expect(checkWithConsentMock).toHaveBeenCalledWith(
      "ripgrep-tools",
      "cli:execute",
      expect.anything(),
      expect.objectContaining({ context: "executeCliTool" })
    )
    expect(detectCliMock).toHaveBeenCalledWith("rg", undefined)
    expect(invokeMock).toHaveBeenCalledWith(
      "plugin_cli_exec",
      expect.objectContaining({
        request: expect.objectContaining({
          program: "C:/bin/rg.exe",
          // cwd policy "workspace" resolved from the running invocation.
          cwd: "C:/work/repo",
        }),
      })
    )
    expect(auditAddMock).toHaveBeenCalled()
  })

  it("binds both permission and plugin binary prompts to the current attempt", async () => {
    const signal = new AbortController().signal
    evaluateCliBinaryMock.mockResolvedValueOnce({
      allowed: false,
      requiresPrompt: true,
      reason: "review binary",
    })
    await executeCliTool(
      "files",
      { ...TOOL, cwd: undefined, binary: { kind: "plugin-dir", relPath: "bin/tool" } },
      { pattern: "x" },
      { pluginPath: "/plugins/files", requiresBinaries: [], signal }
    )
    expect(checkWithConsentMock).toHaveBeenLastCalledWith(
      "files",
      "cli:execute",
      expect.anything(),
      expect.objectContaining({ signal })
    )
    expect(binaryRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "files", permission: "cli:execute" }),
      { signal }
    )
  })

  it("cancels only the current native attempt and discards a late result", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const controller = new AbortController()
    const invoke = invokeMock as jest.Mock
    invoke.mockClear()
    auditAddMock.mockClear()
    invoke.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { stdout: "stale", stderr: "", exitCode: 0, timedOut: false, truncated: false }
    })
    const run = (signal: AbortSignal) =>
      executeCliTool(
        "files",
        { ...TOOL, cwd: undefined },
        { pattern: "x" },
        {
          pluginPath: "/plugins/files",
          requiresBinaries: [{ name: "rg" }],
          invocationId: "attempts",
          signal,
        }
      )
    const task = run(controller.signal)
    await entered.promise
    const finished = new AbortController()
    await expect(run(finished.signal)).resolves.toMatchObject({ output: "found" })
    finished.abort()
    expect(invoke).toHaveBeenCalledTimes(2)
    const firstId = invoke.mock.calls[0][1].request.callId
    const secondId = invoke.mock.calls[1][1].request.callId
    controller.abort()
    release.resolve()
    await expect(task).rejects.toMatchObject({ code: "execution-failed" })
    expect(firstId).toEqual(expect.any(String))
    expect(secondId).toEqual(expect.any(String))
    expect(firstId).not.toBe(secondId)
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(invoke).toHaveBeenLastCalledWith("plugin_cli_exec", {
      request: { cancel: { pluginId: "files", callId: firstId } },
    })
    expect(auditAddMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: "files", error: expect.stringMatching(/cancel/i) })
    )
  })

  it("keeps a confirmed write receipt if the caller cancels during native completion", async () => {
    const caller = new AbortController()
    invokeMock.mockClear()
    auditAddMock.mockClear()
    invokeMock.mockImplementationOnce(async () => {
      caller.abort()
      return { stdout: "committed", stderr: "", exitCode: 0, timedOut: false, truncated: false }
    })
    await expect(
      executeCliTool(
        "files",
        { ...TOOL, access: "write", cwd: undefined },
        { pattern: "x" },
        {
          pluginPath: "/plugins/files",
          requiresBinaries: [{ name: "rg" }],
          signal: caller.signal,
          activationSignal: new AbortController().signal,
        }
      )
    ).resolves.toMatchObject({ output: "committed", exitCode: 0 })
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenLastCalledWith("plugin_cli_exec", {
      request: { cancel: { pluginId: "files", callId: expect.any(String) } },
    })
    expect(auditAddMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: "files", error: null })
    )
  })

  it.each(["completion", "audit"])(
    "discards a confirmed receipt if the database epoch changes during %s",
    async (stage) => {
      auditAddMock.mockClear()
      invokeMock.mockImplementationOnce(async () => {
        if (stage === "completion") mockDatabaseEpoch++
        return {
          stdout: "previous owner",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
        }
      })
      if (stage === "audit") {
        auditAddMock.mockImplementationOnce(async () => {
          mockDatabaseEpoch++
          return undefined
        })
      }
      await expect(
        executeCliTool(
          "files",
          { ...TOOL, access: "write", cwd: undefined },
          { pattern: "private" },
          { pluginPath: "/plugins/files", requiresBinaries: [{ name: "rg" }] }
        )
      ).rejects.toMatchObject({ code: "execution-failed" })
      expect(auditAddMock).toHaveBeenCalledTimes(stage === "completion" ? 0 : 1)
    }
  )

  it("does not log a previous account's command to a newly selected database", async () => {
    auditAddMock.mockClear()
    invokeMock.mockImplementationOnce(async () => {
      mockDatabaseEpoch++
      throw new Error("command cancelled")
    })
    await expect(
      executeCliTool(
        "files",
        { ...TOOL, cwd: undefined },
        { pattern: "private" },
        {
          pluginPath: "/plugins/files",
          requiresBinaries: [{ name: "rg" }],
        }
      )
    ).rejects.toMatchObject({ code: "execution-failed" })
    expect(auditAddMock).not.toHaveBeenCalled()
  })

  it("routes plugin-dir binaries through the real policy seam", async () => {
    const pluginDirTool: PluginCliToolDef = {
      ...TOOL,
      cwd: undefined,
      binary: { kind: "plugin-dir", relPath: "bin/tool.exe" },
    }
    await executeCliTool(
      "ripgrep-tools",
      pluginDirTool,
      { pattern: "x" },
      {
        pluginPath: "C:/plugins/rg",
        requiresBinaries: [],
      }
    )
    // v109: the policy is handed only facts we can verify ourselves. No
    // publisher identity is threaded through — `manifest.author.publicKey`
    // used to arrive here and buy a silent spawn.
    expect(evaluateCliBinaryMock).toHaveBeenCalledWith({
      pluginId: "ripgrep-tools",
      binaryPath: "C:/plugins/rg/bin/tool.exe",
      pluginPath: "C:/plugins/rg",
    })
  })
})
