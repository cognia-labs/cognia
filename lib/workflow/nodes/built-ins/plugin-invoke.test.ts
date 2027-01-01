/**
 * @jest-environment jsdom
 *
 * Tests for the `action.plugin.invoke` executor: plugin agent tools through
 * the unified `invokePluginTool` seam.
 */
import "fake-indexeddb/auto"

jest.mock("@/lib/db/plugins", () => ({
  getPlugin: jest.fn(async (pluginId: string) =>
    pluginId === "plug-a"
      ? {
          id: "plug-a",
          name: "Plugin A",
          version: "1.0.0",
          status: "enabled",
          source: "builtin",
          type: "frontend",
          enabled: true,
          capabilities: ["tools"],
          path: "builtin://plug-a",
          manifest: { id: "plug-a", version: "1.0.0", permissions: [] },
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined
  ),
}))

// Importing built-ins triggers their side-effecting registrations.
import "."
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { getExecutor } from "../registry"
import {
  __setInvokePluginToolDepsForTesting,
  type InvokePluginToolDeps,
} from "@/lib/plugin/core/invoke-plugin-tool"
import type {
  StepExecutionContext,
  StepExecutionResult,
  TriggerEvent,
} from "@cognia/plugin-contract/types/workflow/visual"
import { workflowVersionDigest } from "@/lib/workflow/versioning/version-snapshot"

const trigger: TriggerEvent = {
  workflowId: "wf",
  kind: "trigger.manual",
  payload: {},
  originAt: 1_700_000_000,
}

function makeCtx(
  params: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal
): StepExecutionContext<Record<string, unknown>> {
  return {
    runId: "run_test",
    workflowId: "wf",
    stepId: "n_plugin",
    params,
    upstream: {},
    trigger,
    signal,
    log: () => undefined,
    resolveSecret: async () => undefined,
  } as StepExecutionContext<Record<string, unknown>>
}

async function exec(params: Record<string, unknown>, signal?: AbortSignal) {
  const reg = getExecutor("action.plugin.invoke", 1)
  if (!reg) throw new Error("action.plugin.invoke not registered")
  return reg.execute(makeCtx(params, signal))
}

function makeSeamDeps(overrides?: {
  status?: string
  execute?: jest.Mock
  toolName?: string
  retryable?: boolean
}): InvokePluginToolDeps & { execute: jest.Mock } {
  const execute = overrides?.execute ?? jest.fn().mockResolvedValue({ rows: 3 })
  const toolName = overrides?.toolName ?? "demo_tool"
  return {
    execute,
    getManager: () => ({
      getPlugin: (pluginId: string) =>
        pluginId === "plug-a"
          ? {
              status: overrides?.status ?? "enabled",
              config: {},
              manifest: { permissions: [] },
            }
          : undefined,
      getRegistry: () => ({
        getTool: (name: string) =>
          name === toolName
            ? {
                name: toolName,
                pluginId: "plug-a",
                definition: {
                  name: toolName,
                  description: "d",
                  parametersSchema: {},
                  ...(overrides?.retryable ? { retryable: true } : {}),
                },
                execute,
              }
            : undefined,
      }),
      handleActivationEvent: async () => {},
    }),
    getGuard: () => ({
      getTier: () => "silent" as const,
      checkWithConsent: async () => true,
    }),
    getBroker: () => ({ request: async () => true }),
    resolveSandboxRuntimeRef: () => undefined,
  }
}

describe("action.plugin.invoke", () => {
  const fixture = createDbTestFixture()
  beforeAll(async () => {
    await fixture.initialize()
    await startToolExecutionRun("plugin-step-test", {
      runId: "execution:workflow:run_test",
      localAuthorization: LOCAL_PERSON_RUN,
    })
  })
  afterAll(fixture.dispose)
  afterEach(() => {
    __setInvokePluginToolDepsForTesting(null)
  })
  it("rejects an unverified run without dispatch or mutation of the arguments", async () => {
    const deps = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps)
    const args = { q: "unchanged" }
    const ctx = makeCtx({ pluginId: "plug-a", toolName: "demo_tool", args })
    await expect(
      getExecutor("action.plugin.invoke", 1)!.execute({ ...ctx, runId: "missing" })
    ).rejects.toMatchObject({ code: "personal-egress-denied" })
    expect(deps.execute).not.toHaveBeenCalled()
    expect(args).toEqual({ q: "unchanged" })
  })

  it("rejects plugin drift from an immutable release lock", async () => {
    const reg = getExecutor("action.plugin.invoke", 1)
    if (!reg) throw new Error("action.plugin.invoke not registered")
    const manifest = { id: "plug-a", version: "1.0.0", permissions: [] }
    const ctx = makeCtx({ pluginId: "plug-a", toolName: "demo_tool" })
    ctx.executionBinding = {
      versionId: "version-1",
      deploymentId: "deployment-1",
      deploymentRevision: 1,
      entrypoint: "portal",
      caller: "portal",
      dependencyLock: {
        workflows: {},
        indexes: {},
        plugins: {
          "plug-a": {
            pluginId: "plug-a",
            version: "2.0.0",
            manifestDigest: workflowVersionDigest(manifest),
            capabilities: ["tools"],
            runtimeProfile: "headless",
          },
        },
      },
    }

    await expect(reg.execute(ctx)).rejects.toMatchObject({
      code: "plugin-version-drift",
      retryable: false,
    })
  })

  it("invokes a plugin tool through the seam and wraps the result", async () => {
    const deps = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps)

    const r: StepExecutionResult = await exec({
      pluginId: "plug-a",
      toolName: "demo_tool",
      args: { q: "x" },
    })

    expect(r.output).toEqual({
      pluginId: "plug-a",
      toolName: "demo_tool",
      ok: true,
      data: { rows: 3 },
    })
    expect(deps.execute).toHaveBeenCalledWith({ q: "x" }, expect.anything())
  })

  it("threads the step's AbortSignal into the tool context", async () => {
    const deps = makeSeamDeps()
    __setInvokePluginToolDepsForTesting(deps)
    const controller = new AbortController()

    await exec({ pluginId: "plug-a", toolName: "demo_tool" }, controller.signal)

    expect(deps.execute).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: controller.signal })
    )
  })

  it("fails non-retryably when toolName is missing", async () => {
    await expect(exec({ pluginId: "plug-a" })).rejects.toMatchObject({
      message: expect.stringContaining("requires 'toolName'"),
      retryable: false,
    })
  })

  it("maps tool-not-found seam errors to a non-retryable failure", async () => {
    __setInvokePluginToolDepsForTesting(makeSeamDeps())

    await expect(exec({ pluginId: "plug-a", toolName: "missing_tool" })).rejects.toMatchObject({
      message: expect.stringContaining("no registered tool"),
      retryable: false,
    })
  })

  it("maps plugin-disabled seam errors to a non-retryable failure", async () => {
    __setInvokePluginToolDepsForTesting(makeSeamDeps({ status: "disabled" }))

    await expect(exec({ pluginId: "plug-a", toolName: "demo_tool" })).rejects.toMatchObject({
      message: expect.stringContaining("not enabled"),
      retryable: false,
    })
  })

  it("leaves it to the tool's author whether a failed call may be repeated", async () => {
    const attempt = async (retryable?: boolean) => {
      const execute = jest.fn().mockRejectedValue(new Error("fetch failed"))
      __setInvokePluginToolDepsForTesting(makeSeamDeps({ execute, retryable }))
      const rejection = await exec({ pluginId: "plug-a", toolName: "demo_tool" }).catch(
        (err: Error) => err
      )
      // The step's retry policy repeats the call, never the seam inside it.
      expect(execute).toHaveBeenCalledTimes(1)
      return rejection
    }
    await expect(attempt()).resolves.toMatchObject({ message: "fetch failed", retryable: false })
    await expect(attempt(true)).resolves.toMatchObject({ retryable: true })
  })

  it("fails non-retryably when pluginId is missing", async () => {
    await expect(exec({ toolName: "demo_tool" })).rejects.toMatchObject({
      message: expect.stringContaining("requires 'pluginId'"),
      retryable: false,
    })
  })
})
