/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

const isPluginToolRepeatable = jest.fn(async (_pluginId: string, _toolName: string) => false)
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => ({
  ...jest.requireActual("@/lib/plugin/core/invoke-plugin-tool"),
  isPluginToolRepeatable: (pluginId: string, toolName: string) =>
    isPluginToolRepeatable(pluginId, toolName),
}))

import "@/lib/workflow/nodes/built-ins"
import "@/lib/squads/patterns"
import { loadModuleWorkflowNodes } from "@/lib/workflow/nodes/module-nodes"
import { getExecutor, listRegisteredKinds } from "@/lib/workflow/nodes/registry"
import type {
  WorkflowNodeData,
  WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { mayRunAgain, REPEAT_RULES, stepOperationId } from "./step-repeat"

const ask = async (
  kind: string,
  params: Record<string, unknown> = {},
  opts: { retryable?: boolean; maxRetries?: number; pluginId?: string } = {}
) =>
  mayRunAgain(
    { kind: kind as WorkflowNodeKind, retryable: opts.retryable, pluginId: opts.pluginId },
    {
      data: {
        label: kind,
        params,
        ...(opts.maxRetries === undefined
          ? {}
          : { errorHandling: { retry: { maxRetries: opts.maxRetries } } }),
      } as WorkflowNodeData,
    },
    params
  )

describe("mayRunAgain", () => {
  it("runs a step again that says nothing against it", async () => {
    await expect(ask("data.set")).resolves.toBe(true)
    await expect(ask("action.connector.send")).resolves.toBe(true)
  })

  it("does not run a step again that may not be retried, unless it resumes", async () => {
    const fixed = { retryable: false }
    await expect(ask("action.terminal.script", {}, fixed)).resolves.toBe(false)
    await expect(ask("action.approval.request", {}, fixed)).resolves.toBe(true)
    await expect(ask("action.agent.turn", {}, fixed)).resolves.toBe(false)
    await expect(ask("action.agent.turn", { toolsEnabled: false }, fixed)).resolves.toBe(true)
  })

  it.each([
    ["action.fs.write", { mode: "append" }, { mode: "overwrite" }],
    ["action.skill.upsert", {}, { skillId: "s1" }],
    ["action.goal.template.upsert", { templateId: " " }, { templateId: "t1" }],
    ["io.http", { method: "post" }, { method: "put" }],
    ["io.http", { method: "POST" }, { method: "POST", headers: { "idempotency-key": "k" } }],
  ])("tells a second effect of %s from the same one", async (kind, second, same) => {
    await expect(ask(kind, second)).resolves.toBe(false)
    await expect(ask(kind, same)).resolves.toBe(true)
  })

  it("lets a retry set on the step itself repeat a second effect", async () => {
    await expect(ask("action.mcp.invokeTool")).resolves.toBe(false)
    await expect(ask("action.mcp.invokeTool", {}, { maxRetries: 0 })).resolves.toBe(false)
    await expect(ask("action.mcp.invokeTool", {}, { maxRetries: 2 })).resolves.toBe(true)
  })

  it("repeats a plugin tool only when its plugin says so, whatever the step says", async () => {
    const params = { pluginId: "p", toolName: "t" }
    await expect(ask("action.plugin.invoke", params, { maxRetries: 3 })).resolves.toBe(false)
    isPluginToolRepeatable.mockResolvedValueOnce(true)
    await expect(ask("action.plugin.invoke", params)).resolves.toBe(true)
    expect(isPluginToolRepeatable).toHaveBeenLastCalledWith("p", "t")
  })
})

describe("a plugin's own step", () => {
  const own = (opts: { retryable?: boolean; maxRetries?: number } = {}) =>
    ask("acme.action.pay", {}, { ...opts, pluginId: "acme" })

  it("runs again where its plugin says so, or its author sets a retry on it", async () => {
    await expect(own({ retryable: true })).resolves.toBe(true)
    await expect(own({ maxRetries: 1 })).resolves.toBe(true)
  })

  it("does not when nobody said so, or its plugin forbids it", async () => {
    await expect(own()).resolves.toBe(false)
    await expect(own({ retryable: false, maxRetries: 1 })).resolves.toBe(false)
  })
})

describe("stepOperationId", () => {
  const step = { runId: "run_1", stepId: "pay" }

  it("is one UUID for a step of a run, and another for another step or round", async () => {
    const id = await stepOperationId(step)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8/)
    await expect(stepOperationId({ ...step, stepKey: "pay" })).resolves.toBe(id)
    await expect(stepOperationId({ ...step, stepKey: "loop#1:pay" })).resolves.not.toBe(id)
    await expect(stepOperationId({ ...step, runId: "run_2" })).resolves.not.toBe(id)
  })

  it("stays the same in a run that goes on with the work", async () => {
    await expect(
      stepOperationId({
        ...step,
        runId: "run_2",
        lineage: { rootRunId: "run_1", operation: { scope: "run_1", continues: true } },
      })
    ).resolves.toBe(await stepOperationId(step))
  })
})

describe("the kinds the rules name", () => {
  beforeAll(() => loadModuleWorkflowNodes())
  const isFixed = (kind: string) =>
    getExecutor(kind as WorkflowNodeKind, 1)?.retryable === false ||
    getExecutor(kind as WorkflowNodeKind, 2)?.retryable === false

  it("are registered, and sit on the side their registration puts them", () => {
    expect(Object.keys(REPEAT_RULES.RESUMES).filter((kind) => !isFixed(kind))).toEqual([])
    const registered = new Set<string>(listRegisteredKinds())
    expect(
      Object.keys(REPEAT_RULES.SECOND_EFFECT).filter(
        (kind) => !registered.has(kind) || isFixed(kind)
      )
    ).toEqual([])
  })

  it("leave out the ones whose interrupted attempt a person has to check", () => {
    // A new step that may not be retried is either one of these or belongs in RESUMES.
    expect(
      listRegisteredKinds()
        .filter((kind) => isFixed(kind) && !(kind in REPEAT_RULES.RESUMES))
        .sort()
    ).toEqual([
      "action.artifact.create",
      "action.browser.act",
      "action.browser.fillForm",
      "action.browser.replayFlow",
      "action.canvas.create",
      "action.desktop.performAction",
      "action.editor.applyEdit",
      "action.memory.store",
      "action.mobile.share",
      "action.openapi.write",
      "action.session.create",
      "action.site.build",
      "action.site.deploy",
      "action.site.rollback",
      "action.system.terminal",
      "action.team.compose",
      "action.team.delegate",
      "action.terminal.script",
      "action.terminal.session.run",
    ])
  })
})
