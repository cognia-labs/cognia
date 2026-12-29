/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
}))

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { useRecorderStore } from "@/stores/skills/recorder-store"
import { draftOf, reachDraft, RECORDING, step } from "@/lib/skills/recording/test-support"

import { insertManualStep } from "@/lib/skills/recording/step-model"

import { StageSave } from "./stage-save"

const DRAFT = draftOf({ name: "Monthly export" })

function store() {
  return useRecorderStore.getState()
}

function reachSave() {
  reachDraft([step(1)], DRAFT)
}

function saved() {
  reachSave()
  store().dispatch({ type: "SAVE_REQUESTED" })
  store().dispatch({
    type: "SAVED",
    recordingId: RECORDING,
    skillId: "skill-1",
    draft: DRAFT,
  })
}

function trialStarted() {
  saved()
  store().dispatch({ type: "TRIAL_STARTED", recordingId: RECORDING, sessionId: "session-1" })
}

const NO_HANDLERS = {
  onSave: () => {},
  onStartTrial: () => {},
  onConfirmTrial: () => {},
  onOpenEditor: () => {},
}

function renderStage() {
  const handlers = {
    onSave: jest.fn(),
    onStartTrial: jest.fn(),
    onConfirmTrial: jest.fn(),
    onOpenEditor: jest.fn(),
  }
  render(<StageSave {...handlers} />)
  return handlers
}

beforeEach(() => {
  useRecorderStore.getState().reset()
})

describe("saving", () => {
  it("says when the timeline changed after the draft was written", () => {
    reachSave()
    const { unmount } = render(<StageSave {...NO_HANDLERS} />)
    expect(screen.queryByText("generate.stale")).not.toBeInTheDocument()
    unmount()
    store().dispatch({
      type: "EDIT_STEPS",
      edits: insertManualStep(store().edits, 1, "Wait for the list"),
    })
    const { onSave } = renderStage()
    expect(screen.getByText("generate.stale")).toBeInTheDocument()
    expect(screen.getByText("save.staleHint")).toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /save\.run/ })).toBeEnabled()
  })

  it("saves the draft", async () => {
    reachSave()
    const { onSave } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: /save\.run/ }))
    expect(onSave).toHaveBeenCalled()
  })

  it("refuses to save with no draft to save", () => {
    renderStage()
    expect(screen.getByRole("button", { name: /save\.run/ })).toBeDisabled()
  })

  it("shows progress and blocks a second click while the transaction runs", () => {
    reachSave()
    store().dispatch({ type: "SAVE_REQUESTED" })
    renderStage()
    expect(screen.getByRole("button", { name: /save\.saving/ })).toBeDisabled()
  })

  it("reports a failed save and leaves the action available to retry", () => {
    // The transaction rolled back, so nothing the user wrote is gone.
    reachSave()
    store().dispatch({ type: "SAVE_REQUESTED" })
    store().dispatch({
      type: "SAVE_FAILED",
      recordingId: RECORDING,
      error: { code: "saveFailed", detail: "quota exceeded" },
    })
    renderStage()
    expect(screen.getByText("save.failed")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /save\.run/ })).toBeEnabled()
  })
})

describe("after saving", () => {
  it("says the skill was saved, and says it is off", () => {
    // A generated procedure nobody has run does not belong in every
    // conversation's system prompt on the strength of a first draft.
    saved()
    renderStage()
    expect(screen.getByText(/save\.saved.*Monthly export/)).toBeInTheDocument()
    expect(screen.getByText("save.disabledNotice")).toBeInTheDocument()
  })

  it("announces the save politely", () => {
    saved()
    renderStage()
    expect(screen.getByText(/save\.saved/)).toHaveAttribute("aria-live", "polite")
  })

  it("hides the save action once it has succeeded", () => {
    saved()
    renderStage()
    expect(screen.queryByRole("button", { name: /save\.run/ })).not.toBeInTheDocument()
  })

  it("opens the saved skill in the editor", async () => {
    saved()
    const { onOpenEditor } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: "draft.openEditor" }))
    expect(onOpenEditor).toHaveBeenCalled()
  })
})

describe("controlled trial", () => {
  it("offers the trial, and explains what it isolates", async () => {
    saved()
    const { onStartTrial } = renderStage()
    expect(screen.getByText("save.trial.description")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: /save\.trial\.start/ }))
    expect(onStartTrial).toHaveBeenCalled()
  })

  it("does not offer enabling before the trial has been opened", () => {
    saved()
    renderStage()
    expect(screen.queryByRole("button", { name: "save.trial.succeeded" })).not.toBeInTheDocument()
  })

  it("offers enabling once the trial session exists", async () => {
    trialStarted()
    const { onConfirmTrial } = renderStage()
    await userEvent.click(screen.getByRole("button", { name: "save.trial.succeeded" }))
    expect(onConfirmTrial).toHaveBeenCalled()
  })

  it("enabling is a separate, explicit act — never the trial itself", () => {
    trialStarted()
    renderStage()
    expect(store().trialConfirmed).toBe(false)
    expect(screen.getByText("save.trial.opened")).toBeInTheDocument()
  })

  it("confirms the skill is on once the user says the trial worked", () => {
    trialStarted()
    store().dispatch({ type: "TRIAL_CONFIRMED", recordingId: RECORDING })
    renderStage()
    const confirmation = screen.getByText(/save\.trial\.enabled.*Monthly export/)
    expect(confirmation).toHaveAttribute("aria-live", "polite")
    expect(screen.queryByRole("button", { name: "save.trial.succeeded" })).not.toBeInTheDocument()
  })
})
