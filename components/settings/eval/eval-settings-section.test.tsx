/**
 * @jest-environment jsdom
 */
import { act, render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${key}:${JSON.stringify(vals)}` : key,
}))

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

const JUDGE = { providerId: "anthropic", modelId: "claude-x" }
jest.mock("@/components/shared/model-field", () => ({
  ModelField: ({
    label,
    provider,
    model,
    emptyLabel,
    onChange,
  }: {
    label: string
    provider?: string
    model?: string
    emptyLabel: string
    onChange: (choice: typeof JUDGE | null) => void
  }) => (
    <button aria-label={label} onClick={() => onChange(model ? null : JUDGE)}>
      {model ? `${provider}/${model}` : emptyLabel}
    </button>
  ),
}))

let mockSettings: Record<string, unknown> | null
const mockSave = jest.fn()
jest.mock("@/lib/eval/settings", () => ({
  useEvalSettingsView: (selector: (s: unknown) => unknown) => selector(mockSettings),
  evalSettingsView: { update: (patch: unknown) => mockSave(patch) },
}))

import { DEFAULT_EVAL_SETTINGS, MAX_STORED_OUTPUT_CHARS } from "@cognia/eval-core/domain/settings"
import { EvalSettingsSection } from "./eval-settings-section"

beforeEach(() => {
  mockSave.mockClear()
  mockSave.mockResolvedValue(undefined)
  push.mockClear()
  mockSettings = { evalSettings: { defaultK: 1, defaultScorerIds: [] } }
})

afterEach(() => cleanup())

describe("EvalSettingsSection", () => {
  it("renders the four blocks as a flat stack, with no card chrome", () => {
    const { container } = render(<EvalSettingsSection />)
    expect(screen.getByTestId("eval-settings-section")).toBeInTheDocument()
    expect(screen.getByText("judgeTitle")).toBeInTheDocument()
    expect(screen.getByText("runTitle")).toBeInTheDocument()
    expect(screen.getByText("gateTitle")).toBeInTheDocument()
    expect(screen.getByText("costTitle")).toBeInTheDocument()
    expect(container.querySelector("[data-slot='card']")).toBeNull()
  })

  it("folds the two advanced blocks away and back", () => {
    render(<EvalSettingsSection />)
    // Judge and Run are always-open; only gate and cost are disclosures.
    expect(screen.getByTestId("eval-block-gate")).toHaveAttribute("data-open", "true")
    expect(screen.getByTestId("eval-block-cost")).toHaveAttribute("data-open", "true")
    expect(screen.getByTestId("eval-block-judge")).not.toHaveAttribute("data-open")

    fireEvent.click(screen.getByRole("button", { name: /gateTitle/ }))
    expect(screen.getByTestId("eval-block-gate")).toHaveAttribute("data-open", "false")
    expect(screen.queryByLabelText("gateMinPassAt1")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: /gateTitle/ }))
    expect(screen.getByLabelText("gateMinPassAt1")).toBeInTheDocument()
  })

  it("toggles deterministic-only through save", async () => {
    render(<EvalSettingsSection />)
    fireEvent.click(screen.getByRole("switch"))
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({
        evalSettings: expect.objectContaining({ deterministicOnly: true }),
      })
    )
    await screen.findByText("saved") // flush the async save inside act()
  })

  it("persists a changed default k once, on blur, not per keystroke", async () => {
    render(<EvalSettingsSection />)
    const field = screen.getByLabelText("defaultKLabel")
    // Each keystroke used to be a save — and on a paired phone a queued update.
    fireEvent.change(field, { target: { value: "1" } })
    fireEvent.change(field, { target: { value: "3" } })
    expect(mockSave).not.toHaveBeenCalled()
    fireEvent.blur(field)
    expect(mockSave).toHaveBeenCalledTimes(1)
    const last = mockSave.mock.calls.at(-1)![0]
    expect(last.evalSettings.defaultK).toBe(3)
    await screen.findByText("saved")
  })

  it("writes a gate threshold and clears it back to no-gate", async () => {
    render(<EvalSettingsSection />)
    const field = screen.getByLabelText("gateMinPassAt1")
    fireEvent.change(field, { target: { value: "0." } })
    fireEvent.change(field, { target: { value: "0.8" } })
    expect(mockSave).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" })
    })
    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultGate).toEqual({ minPassAt1: 0.8 })
    await screen.findByText("saved") // flush the first save before unmounting
    // Re-render with the persisted value, then clear it → gate becomes undefined.
    mockSettings = {
      evalSettings: { defaultK: 1, defaultScorerIds: [], defaultGate: { minPassAt1: 0.8 } },
    }
    cleanup()
    render(<EvalSettingsSection />)
    fireEvent.change(screen.getByLabelText("gateMinPassAt1"), { target: { value: "" } })
    await act(async () => {
      fireEvent.blur(screen.getByLabelText("gateMinPassAt1"))
    })
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultGate).toBeUndefined()
    await screen.findByText("saved")
  })

  it("opens the eval workspace", () => {
    render(<EvalSettingsSection />)
    fireEvent.click(screen.getByText("openWorkspace"))
    expect(push).toHaveBeenCalledWith("/eval")
  })

  it("explains the coupled disabled state only when deterministic-only is on", () => {
    render(<EvalSettingsSection />)
    expect(screen.queryByText("deterministicActiveHint")).not.toBeInTheDocument()
    cleanup()
    mockSettings = {
      evalSettings: { defaultK: 1, defaultScorerIds: [], deterministicOnly: true },
    }
    render(<EvalSettingsSection />)
    expect(screen.getByText("deterministicActiveHint")).toBeInTheDocument()
  })

  it("flips the gate badge between inactive and active", () => {
    render(<EvalSettingsSection />)
    expect(screen.getByText("gateInactive")).toBeInTheDocument()
    expect(screen.queryByText("gateActive")).not.toBeInTheDocument()
    cleanup()
    mockSettings = {
      evalSettings: { defaultK: 1, defaultScorerIds: [], defaultGate: { minPassAt1: 0.8 } },
    }
    render(<EvalSettingsSection />)
    expect(screen.getByText("gateActive")).toBeInTheDocument()
  })

  it("warns only when min pass^k exceeds min pass@1", () => {
    mockSettings = {
      evalSettings: {
        defaultK: 1,
        defaultScorerIds: [],
        defaultGate: { minPassAt1: 0.9, minPassHatK: 0.5 },
      },
    }
    render(<EvalSettingsSection />)
    expect(screen.queryByText("gateInconsistent")).not.toBeInTheDocument()
    cleanup()
    mockSettings = {
      evalSettings: {
        defaultK: 1,
        defaultScorerIds: [],
        defaultGate: { minPassAt1: 0.5, minPassHatK: 0.9 },
      },
    }
    render(<EvalSettingsSection />)
    expect(screen.getByText("gateInconsistent")).toBeInTheDocument()
  })

  it("flashes a saved status after a change persists", async () => {
    render(<EvalSettingsSection />)
    expect(screen.queryByTestId("eval-save-status")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("switch"))
    expect(await screen.findByText("saved")).toBeInTheDocument()
  })

  it("clears the save status when persistence fails", async () => {
    mockSave.mockRejectedValueOnce(new Error("disk full"))
    render(<EvalSettingsSection />)
    fireEvent.click(screen.getByRole("switch"))
    // The "saving" pill mounts synchronously, then the rejection returns to idle.
    await waitFor(() => expect(screen.queryByTestId("eval-save-status")).not.toBeInTheDocument())
  })

  it("persists every gate and cost threshold, each once on blur", async () => {
    render(<EvalSettingsSection />)
    const commit = async (label: string, value: string) => {
      const field = screen.getByLabelText(label)
      fireEvent.change(field, { target: { value } })
      await act(async () => {
        fireEvent.blur(field)
      })
    }
    await commit("gateMinPassHatK", "0.6")
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultGate).toEqual({ minPassHatK: 0.6 })
    await commit("gateMinScorerPassRate", "0.7")
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultGate.minScorerPassRate).toBe(0.7)
    await commit("gateMaxCost", "5")
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultGate.maxTotalCostUsd).toBe(5)
    await commit("costWarnLabel", "2")
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.costWarnUsd).toBe(2)
    expect(mockSave).toHaveBeenCalledTimes(4)
    await screen.findByText("saved")
  })

  it("stores the judge model with its provider", async () => {
    render(<EvalSettingsSection />)
    fireEvent.click(screen.getByLabelText("judgeModelLabel"))
    expect(mockSave.mock.calls.at(-1)![0].evalSettings).toMatchObject({
      judgeProvider: "anthropic",
      judgeModel: "claude-x",
    })
    await screen.findByText("saved")
  })

  it("resets the judge provider and model back to auto together", async () => {
    mockSettings = { evalSettings: { judgeProvider: "anthropic", judgeModel: "claude-x" } }
    render(<EvalSettingsSection />)
    const field = screen.getByLabelText("judgeModelLabel")
    expect(field).toHaveTextContent("anthropic/claude-x")
    fireEvent.click(field)
    const saved = mockSave.mock.calls.at(-1)![0].evalSettings
    expect([saved.judgeProvider, saved.judgeModel]).toEqual([undefined, undefined])
    await screen.findByText("saved")
  })

  it("keeps the stored k when a typed one is no number, and clamps one out of range", async () => {
    mockSettings = {
      evalSettings: { defaultK: 2, defaultScorerIds: [], defaultGate: { minScorerPassRate: 0.5 } },
    }
    render(<EvalSettingsSection />)
    expect(screen.getByLabelText("gateMinScorerPassRate")).toHaveValue(0.5)
    const k = screen.getByLabelText("defaultKLabel")
    fireEvent.change(k, { target: { value: "abc" } })
    fireEvent.blur(k)
    expect(mockSave).not.toHaveBeenCalled()
    expect(k).toHaveValue(2)
    fireEvent.change(k, { target: { value: "0" } })
    fireEvent.blur(k)
    expect(mockSave.mock.calls.at(-1)![0].evalSettings.defaultK).toBe(1)
    await screen.findByText("saved")
  })
})

describe("EvalSettingsSection — stored answer length", () => {
  // `EvalSettings.maxStoredOutputChars` was the one field of the interface the
  // page did not expose, so `resolveEvalSettings` clamped it to the default on
  // every read and the per-case answer budget could not be changed.
  it("renders the field with the resolved default", () => {
    render(<EvalSettingsSection />)
    expect(screen.getByTestId("eval-stored-output")).toHaveValue(
      DEFAULT_EVAL_SETTINGS.maxStoredOutputChars
    )
  })

  it("reflects a persisted value", () => {
    mockSettings = { evalSettings: { maxStoredOutputChars: 4000 } }
    render(<EvalSettingsSection />)
    expect(screen.getByTestId("eval-stored-output")).toHaveValue(4000)
  })

  it("persists a new value on blur, not per keystroke", async () => {
    render(<EvalSettingsSection />)
    const field = screen.getByTestId("eval-stored-output")
    fireEvent.change(field, { target: { value: "15" } })
    fireEvent.change(field, { target: { value: "1500" } })
    expect(mockSave).not.toHaveBeenCalled()
    fireEvent.blur(field)
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          evalSettings: expect.objectContaining({ maxStoredOutputChars: 1500 }),
        })
      )
    )
  })

  it("clamps a value above the storage ceiling", async () => {
    render(<EvalSettingsSection />)
    fireEvent.change(screen.getByTestId("eval-stored-output"), { target: { value: "999999" } })
    fireEvent.blur(screen.getByTestId("eval-stored-output"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          evalSettings: expect.objectContaining({
            maxStoredOutputChars: MAX_STORED_OUTPUT_CHARS,
          }),
        })
      )
    )
  })

  it("accepts 0 (store nothing) rather than snapping back to the default", async () => {
    render(<EvalSettingsSection />)
    fireEvent.change(screen.getByTestId("eval-stored-output"), { target: { value: "0" } })
    fireEvent.blur(screen.getByTestId("eval-stored-output"))
    await waitFor(() =>
      expect(mockSave).toHaveBeenCalledWith(
        expect.objectContaining({
          evalSettings: expect.objectContaining({ maxStoredOutputChars: 0 }),
        })
      )
    )
  })
})
