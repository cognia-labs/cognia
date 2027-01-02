/**
 * @jest-environment jsdom
 */
import { selectOption } from "@/lib/testing/select-option"
import { EvalTargetUnavailableError } from "@/lib/ai/eval/run-config"
import { getServerRuntimeSnapshot, setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${key}:${JSON.stringify(vals)}` : key,
}))
const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
// The dialog reads the dataset's runs (cost estimate) + cases (units) via
// useLiveQuery; jsdom has no IndexedDB, so stub both. Mutable so the cost-guard
// tests can supply a prior run to extrapolate from.
const evalRuns = jest.fn<unknown[], []>(() => [])
const evalCases = jest.fn<unknown[], []>(() => [])
jest.mock("@/hooks/eval/use-eval-data", () => ({
  useEvalRuns: () => evalRuns(),
  useEvalCases: () => evalCases(),
}))

import type { EvalRunConfig } from "@cognia/eval-core/domain/run-config"

const buildConfiguredRunDeps = jest.fn(() => ({
  deps: { sentinel: true },
  deterministicOnly: false,
}))
jest.mock("@/lib/ai/eval/browser-deps", () => ({
  buildConfiguredRunDeps: (...a: unknown[]) => buildConfiguredRunDeps(...(a as [])),
}))
interface ServiceInput {
  datasetId: string
  config: EvalRunConfig
  signal?: AbortSignal
  onProgress?: (p: { done: number; total: number; passing: number; ungraded: number }) => void
}
const runEvalService = jest.fn(async (_input: ServiceInput) => ({
  reports: [{ runId: "r1" }, { runId: "r2" }],
  deterministicOnly: false,
}))
jest.mock("@/lib/ai/eval/service", () => ({
  runEvalService: (...a: unknown[]) => runEvalService(...(a as [ServiceInput])),
}))

import { RunConfigDialog as ConnectedRunConfigDialog } from "./run-config-dialog"
import type { AppSettings } from "@cognia/agent-config-types"
import type { ComponentProps } from "react"

let currentSettings: AppSettings | null = null
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: (selector: (state: { settings: AppSettings | null }) => unknown) =>
    selector({ settings: currentSettings }),
}))

const PICKED = { providerId: "openrouter", modelId: "claude-opus-4-8" }
jest.mock("@/components/shared/model-field", () => ({
  ModelField: (props: {
    label: string
    provider?: string
    model?: string
    emptyLabel: string
    onChange: (choice: typeof PICKED) => void
  }) => (
    <button aria-label={props.label} onClick={() => props.onChange(PICKED)}>
      {props.model ? `${props.provider ?? "?"}/${props.model}` : props.emptyLabel}
    </button>
  ),
}))

const withDefault = {
  defaultProvider: "anthropic",
  defaultModel: "claude-opus-4-8",
} as unknown as AppSettings

// Existing scenarios describe host settings; the production dialog receives
// no settings prop. This fixture supplies them through the host store instead.
function renderDialog({
  appSettings,
  ...props
}: ComponentProps<typeof ConnectedRunConfigDialog> & { appSettings: AppSettings | null }) {
  currentSettings = appSettings
  return render(<ConnectedRunConfigDialog {...props} />)
}
import { useEvalRunStore } from "@/stores/eval/eval-run-store"
import enEval from "@/i18n/messages/en/eval.json"
import zhEval from "@/i18n/messages/zh-CN/eval.json"

afterEach(() => useEvalRunStore.setState({ active: null, controller: null }))
afterEach(() => setRuntimeSnapshot(getServerRuntimeSnapshot()))

beforeEach(() => {
  buildConfiguredRunDeps.mockClear()
  runEvalService.mockClear()
  evalRuns.mockReturnValue([])
  evalCases.mockReturnValue([{ id: "c1" }])
})

describe("RunConfigDialog", () => {
  it("blocks standalone Chat and Twin evaluations and recovers when switched to Workflow", async () => {
    setRuntimeSnapshot({
      target: { kind: "standalone", platform: "web", id: "web-standalone" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    renderDialog({
      datasetId: "d",
      appSettings: { ...withDefault, defaultProvider: "openai", defaultModel: "gpt-4o" },
      options: { twins: [{ id: "twin", name: "Twin" }], workflows: [{ id: "wf", name: "Flow" }] },
      onClose: jest.fn(),
    })
    const run = screen.getByRole("button", { name: "runConfig.run" })
    expect(screen.getByLabelText("runConfig.model")).toHaveTextContent("openai/gpt-4o")
    expect(run).toBeDisabled()
    expect(screen.getByText("standaloneClaudeRequiresHost")).toBeVisible()
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "twin")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "twin")
    expect(screen.getByLabelText("runConfig.twinModel")).toHaveTextContent("openai/gpt-4o")
    expect(run).toBeDisabled()
    fireEvent.click(run)
    expect(runEvalService).not.toHaveBeenCalled()
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "workflow")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "wf")
    expect(screen.queryByText("standaloneClaudeRequiresHost")).not.toBeInTheDocument()
    expect(run).toBeEnabled()
    fireEvent.click(run)
    await waitFor(() => expect(runEvalService).toHaveBeenCalledTimes(1))
    expect(runEvalService.mock.calls[0][0].config.targets).toMatchObject([
      { kind: "workflow", workflowId: "wf" },
    ])
  })

  it("keeps a paired run disabled until its Host grants chat and reconnects", () => {
    const paired = {
      target: { kind: "companion", id: "phone-host", hostKind: "desktop", platform: "mobile" },
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["agent_send"], grants: ["agent.run"] },
    } as const
    setRuntimeSnapshot({ ...paired, host: { ...paired.host, grants: ["host.observe"] } })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    const run = screen.getByRole("button", { name: "runConfig.run" })
    expect(screen.getByRole("alert")).toHaveTextContent("states.requiresGrant")
    expect(run).toBeDisabled()
    act(() => setRuntimeSnapshot({ ...paired, connectionState: "offline" }))
    expect(screen.getByRole("alert")).toHaveTextContent("states.offline")
    expect(run).toBeDisabled()
    act(() => setRuntimeSnapshot(paired))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(run).toBeEnabled()
    expect(runEvalService).not.toHaveBeenCalled()
  })

  it("holds the run, and says why, while the dataset has no cases", () => {
    evalCases.mockReturnValue([])
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    expect(screen.getByTestId("run-config-no-cases")).toHaveTextContent("runConfig.noCases")
    expect(screen.getByRole("button", { name: /runConfig\.run$/ })).toBeDisabled()
  })

  it("runs the default single chat target and reports completion", async () => {
    const onComplete = jest.fn()
    const onClose = jest.fn()
    renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      onClose: onClose,
      onComplete: onComplete,
    })
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const { datasetId, config } = runEvalService.mock.calls[0][0]
    expect(datasetId).toBe("d")
    expect(config.targets).toHaveLength(1)
    expect(config.targets[0]).toEqual({
      kind: "chat",
      label: "claude-opus-4-8",
      providerId: "anthropic",
      model: "claude-opus-4-8",
    })
    expect(onComplete).toHaveBeenCalledWith(2)
    expect(onClose).toHaveBeenCalled()
  })

  it("runs a default saved before providers were named, without inventing a provider", async () => {
    renderDialog({
      datasetId: "d",
      appSettings: { defaultModel: "claude-sonnet-4-6" } as never,
      onClose: jest.fn(),
    })
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const [target] = runEvalService.mock.calls[0][0].config.targets
    expect(target).toEqual({
      kind: "chat",
      label: "claude-sonnet-4-6",
      model: "claude-sonnet-4-6",
    })
  })

  it("compares one model on two providers, and names the two runs apart", async () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("runConfig.addTarget"))
    const models = screen.getAllByLabelText("runConfig.model")
    expect(models).toHaveLength(2)
    fireEvent.click(models[1])
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    expect(runEvalService.mock.calls[0][0].config.targets).toEqual([
      {
        kind: "chat",
        label: "anthropic / claude-opus-4-8",
        providerId: "anthropic",
        model: "claude-opus-4-8",
      },
      {
        kind: "chat",
        label: "openrouter / claude-opus-4-8",
        providerId: "openrouter",
        model: "claude-opus-4-8",
      },
    ])
  })

  it("starts empty without an app default, and does not run a target without a model", async () => {
    renderDialog({ datasetId: "d", appSettings: null, onClose: jest.fn() })
    expect(screen.getByLabelText("runConfig.model")).toHaveTextContent("runConfig.chooseModel")
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("runConfig.noTargets"))
    expect(runEvalService).not.toHaveBeenCalled()

    // A twin needs its model as well as its id.
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "twin")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "twin-1")
    fireEvent.click(screen.getByText("runConfig.addTarget"))
    fireEvent.click(screen.getByLabelText("runConfig.model"))
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    expect(runEvalService.mock.calls[0][0].config.targets).toEqual([
      expect.objectContaining({ kind: "chat", providerId: "openrouter" }),
    ])
  })

  it("passes a scorer subset when some scorers are unchecked", async () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByLabelText("scorerCatalog.cost")) // uncheck one
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const config = runEvalService.mock.calls[0][0].config
    expect(config.scorerIds).not.toContain("cost")
    expect(config.scorerIds.length).toBeGreaterThan(0)
  })

  it("applies the picked model, character, subset and k", async () => {
    renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      options: {
        characters: [{ id: "char-1", name: "Ada" }],
        teams: [{ id: "tm", name: "Team" }],
        workflows: [{ id: "wf", name: "Flow" }],
      },
      onClose: jest.fn(),
    })
    fireEvent.click(screen.getByLabelText("runConfig.model"))
    await selectOption(screen.getByLabelText("runConfig.character"), "char-1")
    fireEvent.change(screen.getByLabelText("runConfig.k"), { target: { value: "3" } })
    await selectOption(screen.getByLabelText("runConfig.split"), "test")
    fireEvent.change(screen.getByLabelText("runConfig.capabilities"), { target: { value: "a, b" } })
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const config = runEvalService.mock.calls[0][0].config
    expect(config.targets[0]).toMatchObject({
      kind: "chat",
      providerId: "openrouter",
      model: "claude-opus-4-8",
      characterId: "char-1",
    })
    expect(config.k).toBe(3)
    expect(config.subset).toEqual({ split: "test", capabilities: ["a", "b"] })
  })

  it("builds team and workflow target specs from the kind select", async () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "team")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "tm1")
    fireEvent.click(screen.getByText("runConfig.addTarget"))
    await selectOption(screen.getAllByLabelText("runConfig.targetKind")[1], "workflow")
    await selectOption(screen.getAllByLabelText("runConfig.targetRef")[1], "wf1")
    expect(screen.queryByLabelText("runConfig.model")).toBeNull()
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const config = runEvalService.mock.calls[0][0].config
    expect(config.targets[0]).toMatchObject({ kind: "team", teamId: "tm1" })
    expect(config.targets[1]).toMatchObject({ kind: "workflow", workflowId: "wf1" })
  })

  it("explains isolated Team capabilities before any legacy matrix launch", async () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    expect(screen.queryByText("lab.executionProfile.teamNoticeTitle")).not.toBeInTheDocument()
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "team")
    expect(screen.getByText("lab.executionProfile.teamNoticeTitle")).toBeVisible()
    expect(screen.getByText("lab.executionProfile.teamNoticeDescription")).toBeVisible()
    expect(runEvalService).not.toHaveBeenCalled()
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "workflow")
    expect(screen.queryByText("lab.executionProfile.teamNoticeTitle")).not.toBeInTheDocument()
  })

  it("builds a Twin target with a registry id, provider and model", async () => {
    renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      options: { twins: [{ id: "twin-1", name: "Alice" }] },
      onClose: jest.fn(),
    })
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "twin")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "twin-1")
    const model = screen.getByLabelText("runConfig.twinModel")
    expect(model).toHaveTextContent("anthropic/claude-opus-4-8")
    fireEvent.click(model)
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    expect(runEvalService.mock.calls[0][0].config.targets[0]).toMatchObject({
      kind: "twin",
      twinId: "twin-1",
      providerId: "openrouter",
      model: "claude-opus-4-8",
    })
  })

  it("surfaces a service failure as an alert", async () => {
    runEvalService.mockRejectedValueOnce(new Error("boom"))
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument())
  })

  it("localizes a launch refusal once and clears it when switching to a valid workflow", async () => {
    runEvalService.mockRejectedValueOnce(
      new EvalTargetUnavailableError({ state: "requires-grant", reason: "missing-grant" })
    )
    const onClose = jest.fn()
    renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      options: { workflows: [{ id: "wf", name: "Flow" }] },
      onClose,
    })
    fireEvent.click(screen.getByText("runConfig.run"))
    expect(await screen.findByRole("alert")).toHaveTextContent(/^states\.requiresGrant$/)
    expect(onClose).not.toHaveBeenCalled()
    await selectOption(screen.getByLabelText("runConfig.targetKind"), "workflow")
    await selectOption(screen.getByLabelText("runConfig.targetRef"), "wf")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(runEvalService.mock.calls[1][0].config.targets).toMatchObject([
      { kind: "workflow", workflowId: "wf" },
    ])
  })

  it("uses the current host notice if a host disappears during dispatch, then recovers", async () => {
    runEvalService.mockImplementationOnce(async () => {
      setRuntimeSnapshot({
        target: { kind: "standalone", platform: "web", id: "web-standalone" },
        vaultState: "unlocked",
        connectionState: "online",
      })
      throw new EvalTargetUnavailableError({ state: "unsupported", reason: "requires-companion" })
    })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    const run = screen.getByRole("button", { name: "runConfig.run" })
    fireEvent.click(run)
    await waitFor(() => expect(useEvalRunStore.getState().active).toBeNull())
    expect(screen.getByRole("alert")).toHaveTextContent(/^standaloneClaudeRequiresHost$/)
    expect(run).toBeDisabled()
    act(() => setRuntimeSnapshot(getServerRuntimeSnapshot()))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(run).toBeEnabled()
  })

  it("offers cancel from the first moment, before any progress tick", async () => {
    // The button used to be gated on `progress`, which only exists after case 1
    // completes — on a real target that is minutes with no way out.
    let release: () => void = () => {}
    let capturedSignal: AbortSignal | undefined
    runEvalService.mockImplementationOnce(async ({ signal }: ServiceInput) => {
      capturedSignal = signal
      await new Promise<void>((r) => {
        release = r
      })
      return { reports: [{ runId: "r1" }], deterministicOnly: false }
    })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("runConfig.run"))
    expect(await screen.findByTestId("run-progress")).toHaveTextContent("runConfig.starting")
    fireEvent.click(screen.getByText("runConfig.cancelRun"))
    expect(capturedSignal?.aborted).toBe(true)
    release()
    await waitFor(() => expect(useEvalRunStore.getState().active).toBeNull())
  })

  it("keeps the run in the store so closing the dialog does not orphan it", async () => {
    let release: () => void = () => {}
    runEvalService.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        release = r
      })
      return { reports: [{ runId: "r1" }], deterministicOnly: false }
    })
    const { unmount } = renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      onClose: jest.fn(),
    })
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(useEvalRunStore.getState().active).not.toBeNull())
    // Closing the dialog used to drop the AbortController while the promise
    // kept running and writing results.
    unmount()
    expect(useEvalRunStore.getState().controller).not.toBeNull()
    useEvalRunStore.getState().cancel()
    release()
    await waitFor(() => expect(useEvalRunStore.getState().active).toBeNull())
  })

  it("shows progress while running and supports cancel", async () => {
    let capturedSignal: AbortSignal | undefined
    let release: () => void = () => {}
    runEvalService.mockImplementationOnce(async ({ onProgress, signal }: ServiceInput) => {
      capturedSignal = signal
      onProgress?.({ done: 3, total: 4, passing: 1, ungraded: 2 })
      await new Promise<void>((r) => {
        release = r
      })
      return { reports: [{ runId: "r1" }], deterministicOnly: false }
    })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("runConfig.run"))
    expect(await screen.findByTestId("run-progress")).toBeInTheDocument()
    // The ungraded count is shown alongside `passing`: a live "1 passing" that
    // is really "2 of these 3 were never graded" is the most misleading thing
    // this progress line can say.
    expect(
      screen.getByText('runConfig.progress:{"done":3,"total":4,"passing":1,"ungraded":2}')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByText("runConfig.cancelRun"))
    expect(capturedSignal?.aborted).toBe(true)
    release()
    await waitFor(() => expect(useEvalRunStore.getState().active).toBeNull())
  })

  it("removes an added target row", () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("runConfig.addTarget"))
    expect(screen.getAllByLabelText("runConfig.model")).toHaveLength(2)
    fireEvent.click(screen.getAllByLabelText("runConfig.removeTarget")[0])
    expect(screen.getAllByLabelText("runConfig.model")).toHaveLength(1)
  })

  describe("cost guard", () => {
    // Extrapolated from the most recent run: $2 over 10 case×rep = $0.20/unit.
    const priorRun = { runId: "old", createdAt: 1, totalCostUsd: 2, caseCount: 10, k: 1 }
    const settings = (costWarnUsd?: number) =>
      ({
        ...withDefault,
        ...(costWarnUsd !== undefined ? { evalSettings: { costWarnUsd } } : {}),
      }) as never

    it("estimates cost from the most recent run once one exists", () => {
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }, { id: "c2" }])
      renderDialog({ datasetId: "d", appSettings: settings(), onClose: jest.fn() })
      // 0.20/unit × 2 cases × k1 × 1 target
      expect(screen.getByText(/cost\.estimate/)).toHaveTextContent('{"cost":"0.40"}')
    })

    it.each(["unavailable", "partial"])(
      "does not extrapolate %s prior cost into a cheap launch estimate",
      (costAvailability) => {
        evalRuns.mockReturnValue([{ ...priorRun, metricAvailability: { cost: costAvailability } }])
        renderDialog({ datasetId: "d", appSettings: settings(100), onClose: jest.fn() })
        expect(screen.getByText("lab.review.metricUnavailable")).toBeVisible()
        expect(screen.queryByText(/cost\.estimate/)).not.toBeInTheDocument()
      }
    )

    it("requires a second click to run once the estimate exceeds the guard", async () => {
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }, { id: "c2" }])
      renderDialog({ datasetId: "d", appSettings: settings(0.1), onClose: jest.fn() })
      expect(screen.getByText(/cost\.overBudget/)).toBeInTheDocument()

      // The confirming click is the one labelled "anyway". The labels used to
      // be inverted: "run anyway" showed BEFORE the confirmation (where the
      // click only acknowledged) and reverted to plain "run" for the click
      // that actually spent the money.
      expect(screen.queryByTestId("cost-confirm")).not.toBeInTheDocument()
      fireEvent.click(screen.getByText("runConfig.run"))
      expect(runEvalService).not.toHaveBeenCalled()
      // …and the first click gets visible feedback, not just a label swap.
      expect(screen.getByTestId("cost-confirm")).toBeInTheDocument()

      fireEvent.click(screen.getByText("runConfig.runAnyway"))
      await waitFor(() => expect(runEvalService).toHaveBeenCalledTimes(1))
    })

    it("re-arms the guard when the configuration changes after acknowledging", async () => {
      // `costAck` used to latch forever, so acknowledging a small run also
      // pre-approved the far bigger one you get after adding targets.
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }, { id: "c2" }])
      renderDialog({ datasetId: "d", appSettings: settings(0.1), onClose: jest.fn() })
      fireEvent.click(screen.getByText("runConfig.run"))
      expect(screen.getByText("runConfig.runAnyway")).toBeInTheDocument()
      // Raise k → the estimate changes → the acknowledgement no longer applies.
      fireEvent.change(screen.getByLabelText("runConfig.k"), { target: { value: "5" } })
      expect(screen.getByText("runConfig.run")).toBeInTheDocument()
      expect(screen.queryByTestId("cost-confirm")).not.toBeInTheDocument()
      expect(runEvalService).not.toHaveBeenCalled()
    })

    it("does not warn when the estimate is within the guard", () => {
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }])
      renderDialog({ datasetId: "d", appSettings: settings(100), onClose: jest.fn() })
      expect(screen.queryByText(/cost\.overBudget/)).not.toBeInTheDocument()
      expect(screen.getByText("runConfig.run")).toBeInTheDocument()
      expect(screen.queryByTestId("cost-confirm")).not.toBeInTheDocument()
    })

    it("runs on the first click when no cost guard is configured", async () => {
      // Without a guard there is nothing to confirm — the extra click would be
      // pure friction.
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }, { id: "c2" }])
      renderDialog({ datasetId: "d", appSettings: settings(), onClose: jest.fn() })
      fireEvent.click(screen.getByText("runConfig.run"))
      await waitFor(() => expect(runEvalService).toHaveBeenCalledTimes(1))
    })

    it("drops the confirmation once the run starts", async () => {
      evalRuns.mockReturnValue([priorRun])
      evalCases.mockReturnValue([{ id: "c1" }, { id: "c2" }])
      let release: () => void = () => {}
      runEvalService.mockImplementationOnce(async () => {
        await new Promise<void>((r) => {
          release = r
        })
        return { reports: [{ runId: "r1" }], deterministicOnly: false }
      })
      renderDialog({ datasetId: "d", appSettings: settings(0.1), onClose: jest.fn() })
      fireEvent.click(screen.getByText("runConfig.run"))
      fireEvent.click(screen.getByText("runConfig.runAnyway"))
      await waitFor(() => expect(screen.queryByTestId("cost-confirm")).not.toBeInTheDocument())
      release()
      await waitFor(() => expect(useEvalRunStore.getState().active).toBeNull())
    })
  })

  it("names the configured judge model in the judge indicator", () => {
    renderDialog({
      datasetId: "d",
      appSettings: { defaultModel: "m", evalSettings: { judgeModel: "claude-opus-4-8" } } as never,
      onClose: jest.fn(),
    })
    expect(screen.getByText(/judge\.using/)).toHaveTextContent("claude-opus-4-8")
  })

  it("says so when no judge client resolves, instead of naming a model that will not run", () => {
    buildConfiguredRunDeps.mockReturnValue({
      deps: { sentinel: true },
      deterministicOnly: true,
    })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    expect(screen.getByText("judge.deterministic")).toBeInTheDocument()
    expect(screen.getByText("runConfig.deterministicOnly")).toBeInTheDocument()
    buildConfiguredRunDeps.mockReturnValue({ deps: { sentinel: true }, deterministicOnly: false })
  })

  it("drops judge scorers from the selection when no judge will run", async () => {
    // They used to render checked AND greyed out — claiming they would run
    // while the picker said they could not.
    buildConfiguredRunDeps.mockReturnValue({
      deps: { sentinel: true },
      deterministicOnly: true,
    })
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    const judge = screen.getByLabelText("scorerCatalog.judge-task-completion")
    expect(judge).toBeDisabled()
    expect(judge).not.toBeChecked()
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    const sent = (runEvalService.mock.calls[0][0] as ServiceInput).config.scorerIds
    expect(sent).not.toContain("judge-task-completion")
    buildConfiguredRunDeps.mockReturnValue({ deps: { sentinel: true }, deterministicOnly: false })
  })

  it("selects a target's character back to the default", async () => {
    renderDialog({
      datasetId: "d",
      appSettings: withDefault,
      options: { characters: [{ id: "char-1", name: "Ada" }] },
      onClose: jest.fn(),
    })
    const picker = screen.getByLabelText("runConfig.character")
    await selectOption(picker, "char-1")
    await selectOption(picker, "")
    fireEvent.click(screen.getByText("runConfig.run"))
    await waitFor(() => expect(runEvalService).toHaveBeenCalled())
    expect(runEvalService.mock.calls[0][0].config.targets[0]).not.toHaveProperty("characterId")
  })

  it("deep-links to the eval settings section", () => {
    renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
    fireEvent.click(screen.getByText("judge.configure"))
    expect(push).toHaveBeenCalledWith("/settings?section=eval")
  })
})

// The mock translator above echoes keys, so a key missing from the catalogs
// passes every test here — the judge row and the cost guard shipped reading
// `eval.judge.deterministic` / `eval.cost.estimate` in the real app. Pin the
// keys this dialog renders that its sibling surfaces do not already cover.
const PINNED_KEYS = [
  "runConfig.model",
  "runConfig.chooseModel",
  "runConfig.noCases",
  "judge.auto",
  "judge.configure",
  "judge.deterministic",
  "judge.using",
  "cost.estimate",
  "cost.overBudget",
  "runConfig.runAnyway",
]
it.each([
  ["en", enEval],
  ["zh-CN", zhEval],
])("has the dialog's judge and cost-guard copy in %s", (_locale, messages) => {
  const lookup = (key: string) =>
    key
      .split(".")
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messages)
  for (const key of PINNED_KEYS) expect([key, lookup(key)]).toEqual([key, expect.any(String)])
  expect(lookup("judge.using")).toContain("{model}")
  expect(lookup("cost.estimate")).toContain("{cost}")
  expect(lookup("cost.overBudget")).toContain("{budget}")
})

it("requires explicit collection mode after the last scorer is unchecked", async () => {
  renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
  for (const button of screen.getAllByRole("button", { name: "scorerPicker.none" }))
    fireEvent.click(button)
  const run = screen.getByRole("button", { name: "runConfig.run" })
  expect(run).toBeDisabled()
  fireEvent.click(screen.getByRole("checkbox", { name: "runConfig.collectOnly" }))
  fireEvent.click(run)
  await waitFor(() => expect(runEvalService).toHaveBeenCalled())
  expect(runEvalService.mock.calls[0][0].config).toMatchObject({ collectOnly: true, scorerIds: [] })
})

it("pins the requested workflow version for deployment evidence", async () => {
  renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
  await selectOption(screen.getByLabelText("runConfig.targetKind"), "workflow")
  await selectOption(screen.getByLabelText("runConfig.targetRef"), "wf")
  fireEvent.change(screen.getByLabelText("runConfig.versionId"), { target: { value: "v1" } })
  fireEvent.click(screen.getByText("runConfig.run"))
  await waitFor(() => expect(runEvalService).toHaveBeenCalled())
  expect(runEvalService.mock.calls[0][0].config.targets[0]).toMatchObject({
    workflowId: "wf",
    versionId: "v1",
  })
})

it("excludes past judge spend from collection-only estimates", () => {
  evalRuns.mockReturnValue([
    {
      runId: "old",
      createdAt: 1,
      caseCount: 1,
      k: 1,
      totalCostUsd: 3,
      targetCostUsd: 1,
      judgeUsage: { calls: 1, costUsd: 2, costStatus: "estimated" },
    },
  ])
  renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
  fireEvent.click(screen.getByRole("checkbox", { name: "runConfig.collectOnly" }))
  expect(screen.getByText(/cost\.estimate/)).toHaveTextContent('{"cost":"1.00"}')
})

it("withholds a paid judge estimate inferred from a different scorer configuration", () => {
  evalRuns.mockReturnValue([
    {
      runId: "old",
      createdAt: 1,
      caseCount: 1,
      k: 1,
      totalCostUsd: 1,
      config: { scorerIds: ["cost"] },
    },
  ])
  renderDialog({ datasetId: "d", appSettings: withDefault, onClose: jest.fn() })
  expect(screen.queryByText(/cost\.estimate/)).not.toBeInTheDocument()
  expect(screen.getByText("lab.review.metricUnavailable")).toBeVisible()
})

it("runs the exact staging split without allowing ad-hoc filters", async () => {
  renderDialog({
    datasetId: "d",
    pinnedWorkflow: { workflowId: "wf", versionId: "v", split: "test" },
    appSettings: null,
    onClose: jest.fn(),
  })
  expect(screen.getByLabelText("runConfig.split")).toBeDisabled()
  expect(screen.getByLabelText("runConfig.capabilities")).toBeDisabled()
  fireEvent.click(screen.getByText("runConfig.run"))
  await waitFor(() => expect(runEvalService).toHaveBeenCalled())
  expect(runEvalService.mock.calls[0][0].config.subset).toEqual({ split: "test" })
})
