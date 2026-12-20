import { bindPersonalOperationOrigin } from "@/lib/execution/personal-operation"
import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
jest.mock("@/lib/sandbox/microvm-bridge", () => ({
  getMicrovmExec: jest.fn(),
  setMicrovmExec: jest.fn(),
}))

jest.mock("@/lib/sandbox/session-runtime", () => ({
  HOST_FALLBACK_RUNTIME_REF: "sandbox-runtime:host-default",
  sandboxSessionRuntime: {
    activeRefForSession: jest.fn(() => "sandbox-runtime:session"),
    decorateComputerUseContext: jest.fn(async (_ref: string, base: object) => ({ ...base })),
    executeSandbox: jest.fn(async () => ({ exit_code: 0 })),
    fileOperation: jest.fn(async () => ({ hash: "hash", content: "guest" })),
    clampRequest: jest.fn((_ref: string, request: object) => request),
    assertWritablePath: jest.fn(),
  },
}))

import { getMicrovmExec, setMicrovmExec } from "@/lib/sandbox/microvm-bridge"
import { sandboxSessionRuntime } from "@/lib/sandbox/session-runtime"
import type { MicrovmExecAdapter, MicrovmExecPayload } from "@cognia/plugin-sdk/api/sandbox"

import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security/permission-guard"

import { createSandboxAPI } from "./sandbox-api"

const adapter = { execute: jest.fn() } as unknown as MicrovmExecAdapter
const PLUGIN_ID = "test-plugin"

describe("createSandboxAPI", () => {
  it("requires filesystem permission for typed guest IO", async () => {
    getPermissionGuard().registerPlugin("unprivileged-lume", [])
    expect(() =>
      createSandboxAPI("unprivileged-lume").fileOperation!("runtime", {
        kind: "read",
        path: "/workspace/x",
      })
    ).toThrow()
    expect(sandboxSessionRuntime.fileOperation).not.toHaveBeenCalled()
  })
  beforeEach(() => {
    jest.clearAllMocks()
    resetPermissionGuard()
    getPermissionGuard().registerPlugin(PLUGIN_ID, [
      "native:process",
      "native:filesystem",
      "native:input",
      "session:read",
    ])
  })

  it("registers and disposes only the adapter it owns", () => {
    const api = createSandboxAPI(PLUGIN_ID)
    const dispose = api.registerMicrovmAdapter(adapter)

    expect(setMicrovmExec).toHaveBeenCalledWith(adapter)
    ;(getMicrovmExec as jest.Mock).mockReturnValue(adapter)
    dispose()
    expect(setMicrovmExec).toHaveBeenLastCalledWith(null)

    ;(setMicrovmExec as jest.Mock).mockClear()
    ;(getMicrovmExec as jest.Mock).mockReturnValue({ execute: jest.fn() })
    dispose()
    expect(setMicrovmExec).not.toHaveBeenCalled()
  })

  it("records only a content-free first-output event for the active local tool", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const { startToolExecutionRun, LOCAL_PERSON_RUN } =
      await import("@/lib/execution/acting-authority")
    await startToolExecutionRun("tool-session", {
      runId: "tool-run",
      localAuthorization:
        LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
    })
    const { runEventJournal } = await import("@/lib/db/execution-runs")
    const append = jest.spyOn(runEventJournal, "append").mockResolvedValue(undefined as never)
    const controller = new AbortController()
    const origin = bindPersonalOperationOrigin(
      { executionRunId: "tool-run", sessionId: "tool-session" },
      { sessionId: "tool-session", toolUseId: "local-call", scope: "local" }
    )
    try {
      const forged = jest.fn()
      const options = { signal: controller.signal, onFirstOutput: forged }
      await withPluginExecutionContext(PLUGIN_ID, origin, () =>
        createSandboxAPI(PLUGIN_ID).execute("ref", {} as never, options)
      )
      const trusted = jest.mocked(sandboxSessionRuntime.executeSandbox).mock.calls[0]?.[2]
      expect(trusted?.onFirstOutput).toEqual(expect.any(Function))
      trusted?.onFirstOutput?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(forged).not.toHaveBeenCalled()
      expect(append).toHaveBeenCalledWith(
        "tool-run",
        expect.objectContaining({
          type: "step.progress",
          payload: {
            stepId: "tool:local-call",
            safeSummary: true,
            summary: "Sandbox output started",
          },
        })
      )
      controller.abort()
      trusted?.onFirstOutput?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(append).toHaveBeenCalledTimes(1)
    } finally {
      append.mockRestore()
      await fixture.dispose()
    }
  })

  it("delegates runtime operations through the host singleton", async () => {
    const api = createSandboxAPI(PLUGIN_ID)
    const request = {
      writable: [],
      readable: [],
      targetFiles: [],
      maxCpuSeconds: 1,
      maxMemoryMb: 32,
      network: "off" as const,
      networkHosts: [],
    }
    const payload = { tool: "bash", command: {}, request } as unknown as MicrovmExecPayload

    expect(api.hostFallbackRuntimeRef).toBe("sandbox-runtime:host-default")
    expect(api.activeRefForSession("session-1")).toBe("sandbox-runtime:session")
    await api.decorateComputerUseContext("runtime-1", { surface: "computerUse" })
    await api.execute("runtime-1", payload)
    expect(api.clampRequest("runtime-1", request)).toBe(request)
    api.assertWritablePath("runtime-1", "/workspace/file", "file")

    expect(sandboxSessionRuntime.executeSandbox).toHaveBeenCalledWith("runtime-1", payload)
    expect(sandboxSessionRuntime.assertWritablePath).toHaveBeenCalledWith(
      "runtime-1",
      "/workspace/file",
      "file"
    )
  })
})

it("R8: public sandbox options cannot replace the Host caller run", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
  await fixture.initialize()
  const { startToolExecutionRun, LOCAL_PERSON_RUN } =
    await import("@/lib/execution/acting-authority")
  try {
    await startToolExecutionRun("bound-sandbox-session", {
      runId: "private-host",
      localAuthorization:
        LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
    })
    getPermissionGuard().registerPlugin("bound-sandbox", ["native:process"])
    await withPluginExecutionContext("bound-sandbox", { executionRunId: "private-host" }, () =>
      createSandboxAPI("bound-sandbox").execute("ref", {} as never, {
        executionRunId: "forged-clear",
      })
    )
    expect(sandboxSessionRuntime.executeSandbox).toHaveBeenLastCalledWith(
      "ref",
      {},
      { executionRunId: "private-host" }
    )
  } finally {
    await fixture.dispose()
  }
})

it("M11: prevents another plugin from overwriting an active MicroVM adapter", async () => {
  const { __resetSandboxAdapterOwnerForTesting, createSandboxAPI } = await import("./sandbox-api")
  const { getPermissionGuard, resetPermissionGuard } =
    await import("@/lib/plugin/security/permission-guard")
  __resetSandboxAdapterOwnerForTesting()
  resetPermissionGuard()
  const guard = getPermissionGuard({ confirmDangerousByDefault: false })
  guard.registerPlugin("owner-vm", ["native:process"])
  guard.registerPlugin("intruder-vm", ["native:process"])

  const owner = createSandboxAPI("owner-vm")
  const intruder = createSandboxAPI("intruder-vm")
  const dispose = owner.registerMicrovmAdapter(jest.fn() as never)
  expect(() => intruder.registerMicrovmAdapter(jest.fn() as never)).toThrow(/owned by "owner-vm"/)
  dispose()
  // After release, another plugin may register cleanly.
  const dispose2 = intruder.registerMicrovmAdapter(jest.fn() as never)
  dispose2()
})
