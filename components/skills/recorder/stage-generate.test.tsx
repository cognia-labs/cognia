/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  useLocale: () => "en",
}))

const prepareGeneration = jest.fn()
jest.mock("@/lib/skills/recording/controller", () => ({
  prepareGeneration: (...args: unknown[]) => prepareGeneration(...args),
}))

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PreparedGeneration } from "@/lib/skills/recording/controller"
import type { GenerationEnvelope } from "@/lib/skills/recording/generation-envelope"
import { excludeStep, setStepEdit } from "@/lib/skills/recording/step-model"
import {
  draftOf,
  provenance,
  reachDraft,
  reachReview,
  RECORDING,
  step,
  typed,
} from "@/lib/skills/recording/test-support"
import { useRecorderStore } from "@/stores/skills/recorder-store"

import { StageGenerate } from "./stage-generate"

const FIRST = draftOf({
  name: "Monthly export",
  description: "Exports invoices.",
  content: "## Steps\n1. Go",
})
const SECOND = draftOf({ ...FIRST, content: "## Steps\n1. Go somewhere else" })

function envelope(patch: Partial<GenerationEnvelope> = {}): GenerationEnvelope {
  return {
    systemPrompt: "SYSTEM PROMPT TEXT",
    userPrompt: "USER PROMPT TEXT",
    redacted: false,
    truncatedSteps: 0,
    describedSteps: 2,
    ...patch,
  }
}

function store() {
  return useRecorderStore.getState()
}

/** What the controller answers for the timeline as it is when it is asked. */
function preparedNow(patch: Partial<GenerationEnvelope> = {}): PreparedGeneration {
  const { recordingId, revision, steps } = store()
  return {
    recordingId,
    revision,
    stepSeqs: steps.map((view) => view.seq),
    locale: "en",
    toolCatalog: ["Read"],
    envelope: envelope(patch),
  }
}

/** A second result, for a draft that is already there. */
function regenerated(draft = SECOND) {
  store().dispatch({
    type: "GENERATE_REQUESTED",
    recordingId: RECORDING,
    revision: store().revision,
  })
  store().dispatch({
    type: "GENERATED",
    recordingId: RECORDING,
    draft,
    provenance: provenance(),
  })
}

async function renderStage(
  props: Partial<React.ComponentProps<typeof StageGenerate>> = {},
  patch: Partial<GenerationEnvelope> = {}
) {
  prepareGeneration.mockImplementation(async () => preparedNow(patch))
  const handlers = { onGenerate: jest.fn(), onManualTemplate: jest.fn() }
  render(<StageGenerate hasModel {...handlers} {...props} />)
  // The payload is worked out in an effect; wait for it rather than asserting
  // against the spinner.
  await screen.findByText(envelope(patch).systemPrompt)
  return handlers
}

beforeEach(() => {
  prepareGeneration.mockReset()
  useRecorderStore.getState().reset()
})

describe("outbound preview", () => {
  beforeEach(() => reachReview())

  it("hands over the very object it shows", async () => {
    // Not a summary and not a reconstruction.
    const { onGenerate } = await renderStage()
    expect(screen.getByText("SYSTEM PROMPT TEXT")).toBeInTheDocument()
    expect(screen.getByText("USER PROMPT TEXT")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: /generate\.run$/ }))
    expect(onGenerate).toHaveBeenCalledTimes(1)
    expect(onGenerate.mock.calls[0][0]).toBe(
      await prepareGeneration.mock.results[prepareGeneration.mock.results.length - 1].value
    )
  })

  it("has nothing to send for a timeline that changed, until the new preview is there", async () => {
    await renderStage()
    let answer!: (value: PreparedGeneration) => void
    prepareGeneration.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    act(() => void store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 2) }))

    expect(screen.queryByText("USER PROMPT TEXT")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeDisabled()

    await act(async () => answer(preparedNow({ userPrompt: "WITHOUT STEP 2" })))
    expect(screen.getByText("WITHOUT STEP 2")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeEnabled()
  })

  it("does not show a payload that was worked out for an earlier timeline", async () => {
    let late!: (value: PreparedGeneration) => void
    prepareGeneration.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)))
    prepareGeneration.mockImplementation(async () => preparedNow({ userPrompt: "NOW" }))
    render(<StageGenerate hasModel onGenerate={jest.fn()} onManualTemplate={jest.fn()} />)
    const earlier = preparedNow({ userPrompt: "BEFORE" })
    act(() => void store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 2) }))
    await screen.findByText("NOW")
    await act(async () => late(earlier))
    expect(screen.queryByText("BEFORE")).not.toBeInTheDocument()
    expect(screen.getByText("NOW")).toBeInTheDocument()
  })

  it("says so when the payload could not be put together, and sends nothing", async () => {
    prepareGeneration.mockRejectedValue(new Error("no database"))
    render(<StageGenerate hasModel onGenerate={jest.fn()} onManualTemplate={jest.fn()} />)
    expect(await screen.findByText("generate.failed")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: "generate.manualFallback" })).toBeEnabled()
  })

  it("says when redaction altered the transcript", async () => {
    await renderStage({}, { redacted: true })
    expect(screen.getByText("generate.redacted")).toBeInTheDocument()
  })

  it("stays quiet about redaction when nothing was changed", async () => {
    await renderStage()
    expect(screen.queryByText("generate.redacted")).not.toBeInTheDocument()
  })

  it("says what was left out of an over-long transcript", async () => {
    await renderStage({}, { truncatedSteps: 12 })
    expect(screen.getByText(/generate\.truncated.*"count":12/)).toBeInTheDocument()
  })
})

describe("running generation", () => {
  it("offers the manual path alongside", async () => {
    reachReview()
    const { onManualTemplate } = await renderStage()
    await userEvent.click(screen.getByRole("button", { name: "generate.manualFallback" }))
    expect(onManualTemplate).toHaveBeenCalled()
  })

  it("disables generation while it is in flight", async () => {
    reachReview()
    store().dispatch({
      type: "GENERATE_REQUESTED",
      recordingId: RECORDING,
      revision: store().revision,
    })
    await renderStage()
    expect(screen.getByRole("button", { name: /generate\.running/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: "generate.manualFallback" })).toBeDisabled()
  })

  it("offers the manual template — a complete skill, not a stub — with no model", async () => {
    reachReview()
    await renderStage({ hasModel: false })
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeDisabled()
    expect(screen.getByText(/generate\.noModel/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "generate.manualFallback" })).toBeEnabled()
  })

  it("says why the last attempt failed", async () => {
    reachReview()
    store().dispatch({
      type: "GENERATE_REQUESTED",
      recordingId: RECORDING,
      revision: store().revision,
    })
    store().dispatch({
      type: "GENERATE_FAILED",
      recordingId: RECORDING,
      error: { code: "generationFailed", detail: "rate limited" },
    })
    await renderStage()
    expect(screen.getByText("generate.failed")).toBeInTheDocument()
    expect(screen.getByText("rate limited")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeEnabled()
  })

  it("switches to regenerate once a draft exists", async () => {
    reachDraft(undefined, FIRST)
    const { onGenerate } = await renderStage()
    expect(screen.queryByRole("button", { name: /generate\.run$/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "generate.regenerate" }))
    expect(onGenerate).toHaveBeenCalled()
  })

  it("warns that a draft no longer matches the edited timeline", async () => {
    reachDraft(undefined, FIRST)
    store().dispatch({
      type: "EDIT_STEPS",
      edits: setStepEdit(store().edits, 1, { intent: "Open the report" }),
    })
    await renderStage()
    expect(screen.getByText("generate.stale")).toBeInTheDocument()
  })

  it("does not warn when only the pictures changed", async () => {
    reachDraft([step(1, { assetId: "asset-1" })], FIRST)
    store().dispatch({
      type: "EDIT_STEPS",
      edits: setStepEdit(store().edits, 1, { screenshotSelected: false }),
    })
    await renderStage()
    expect(screen.queryByText("generate.stale")).not.toBeInTheDocument()
  })
})

describe("tool confirmation", () => {
  it("shows nothing until there is a draft", async () => {
    reachReview()
    await renderStage()
    expect(screen.queryByText("generate.tools.title")).not.toBeInTheDocument()
  })

  it("shows the tools it kept and counts the ones it left out", async () => {
    reachReview()
    store().dispatch({
      type: "GENERATE_REQUESTED",
      recordingId: RECORDING,
      revision: store().revision,
    })
    store().dispatch({
      type: "GENERATED",
      recordingId: RECORDING,
      draft: draftOf({ allowedTools: ["Read"] }),
      provenance: provenance({ unknownTools: ["Teleport"] }),
    })
    await renderStage()
    expect(screen.getByText("Read")).toBeInTheDocument()
    expect(screen.getByText(/generate\.tools\.unknown.*"count":1/)).toBeInTheDocument()
  })

  it("says so when the model claimed no tools at all", async () => {
    reachDraft(undefined, FIRST)
    await renderStage()
    expect(screen.getByText("generate.tools.none")).toBeInTheDocument()
  })

  it("records the user's confirmation and then stops asking", async () => {
    reachDraft(undefined, draftOf({ allowedTools: ["Read"] }))
    await renderStage()
    await userEvent.click(screen.getByRole("button", { name: "generate.tools.confirm" }))
    expect(store().toolsConfirmed).toBe(true)
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "generate.tools.confirm" })
      ).not.toBeInTheDocument()
    )
  })
})

describe("draft editing", () => {
  it("writes name, description and body edits back to the store", async () => {
    reachDraft(undefined, FIRST)
    await renderStage()

    await userEvent.type(screen.getByLabelText("draft.name"), "!")
    expect(store().draft?.name).toBe("Monthly export!")

    await userEvent.type(screen.getByLabelText("draft.descriptionField"), "!")
    expect(store().draft?.description).toBe("Exports invoices.!")

    await userEvent.type(screen.getByLabelText("draft.content"), "!")
    expect(store().draft?.content).toBe("## Steps\n1. Go!")
  })

  it("shows no editor before a draft exists", async () => {
    reachReview()
    await renderStage()
    expect(screen.queryByLabelText("draft.content")).not.toBeInTheDocument()
  })
})

describe("regeneration candidate", () => {
  it("shows the diff instead of replacing the draft", async () => {
    reachDraft(undefined, FIRST)
    regenerated()
    await renderStage()

    expect(store().draft?.content).toBe("## Steps\n1. Go")
    expect(screen.getByRole("heading", { name: "title" })).toBeInTheDocument()
  })

  it("merges the candidate on accept-all", async () => {
    reachDraft(undefined, FIRST)
    regenerated()
    await renderStage()

    await userEvent.click(screen.getByRole("button", { name: "acceptAll" }))
    expect(store().draft?.content).toContain("somewhere else")
    expect(store().candidateDraft).toBeNull()
  })

  it("discards the candidate and keeps the user's draft", async () => {
    reachDraft(undefined, FIRST)
    regenerated()
    await renderStage()

    await userEvent.click(
      within(document.querySelector("header") as HTMLElement).getByRole("button", {
        name: "keepMine",
      })
    )
    expect(store().candidateDraft).toBeNull()
    expect(store().draft?.content).toBe("## Steps\n1. Go")
  })
})

describe("a timeline with open questions", () => {
  // The reducer refuses to generate from one, so an enabled button here would be
  // a button that does nothing.
  it("blocks every path out of this screen and names each question", async () => {
    reachReview([step(1), typed(2, "ORD-42", "Order"), step(3, { element: undefined })])
    await renderStage()
    expect(screen.getByText("generate.blocked")).toBeInTheDocument()
    expect(screen.getByText(/unconfirmedVariable.*"position":2/)).toBeInTheDocument()
    expect(screen.getByText(/stepNeedsIntent.*"position":3/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: "generate.manualFallback" })).toBeDisabled()
  })

  it("blocks regeneration too, not only the first pass", async () => {
    reachDraft([step(1)], FIRST)
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 1) })
    await renderStage()
    expect(screen.getByRole("button", { name: "generate.regenerate" })).toBeDisabled()
    expect(screen.getByText(/noIncludedSteps/)).toBeInTheDocument()
  })

  it("says nothing once there are none", async () => {
    reachReview()
    await renderStage()
    expect(screen.queryByText("generate.blocked")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /generate\.run$/ })).toBeEnabled()
  })
})
