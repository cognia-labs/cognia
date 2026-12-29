/**
 * @jest-environment jsdom
 */

/**
 * The whole panel, driven the way a user drives it: from Start to a saved
 * skill, by its buttons alone. Only what is outside the app is faked — the
 * native recorder and the model. The state machine, the controller and the
 * database are the real ones.
 */

import "fake-indexeddb/auto"

// jsdom has no layout, so the real virtualizer renders zero rows.
jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 56, size: 56 })),
    getTotalSize: () => count * 56,
  }),
}))

const native = {
  /** One answer per command. A test replaces what it wants to be different. */
  answers: {} as Record<string, (args: Record<string, unknown>) => unknown>,
  listeners: new Set<(event: unknown) => void>(),
}
const call = jest.fn(async (command: string, args: Record<string, unknown> = {}) => {
  const answer = native.answers[command]
  if (!answer) throw new Error(`no answer for ${command}`)
  return answer(args)
})
jest.mock("@/lib/tauri", () => ({
  isTauri: () => true,
  transport: {
    call: (...args: unknown[]) => call(...(args as [string])),
    subscribe: (_channel: string, handler: (event: unknown) => void) => {
      native.listeners.add(handler)
      return () => native.listeners.delete(handler)
    },
  },
}))

const complete = jest.fn()
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: () => ({ complete, provider: "anthropic", model: "claude" }),
}))
jest.mock("@/lib/skills/recording/tool-catalog", () => ({
  ...jest.requireActual("@/lib/skills/recording/tool-catalog"),
  collectRegisteredToolNames: async () => ["Read", "Bash"],
}))
jest.mock("@/hooks/shortcuts/use-app-shortcut", () => ({ useAppShortcut: () => undefined }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}))

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

import { getDb } from "@/lib/db/schema"
import { __resetControllerForTesting } from "@/lib/skills/recording/controller"
import {
  __resetRecorderAvailabilityForTesting,
  setRecorderAvailability,
} from "@/lib/skills/recording/recorder-availability"
import { bundle, LIMITS, preflightReport, step, typed } from "@/lib/skills/recording/test-support"
import type { RecordedStep } from "@/lib/skills/recording/types"
import { openRecorder, useRecorderStore } from "@/stores/skills/recorder-store"

import { SkillRecorderRoot } from "./recorder-root"

const FRAME = "iVBORw0KGgo="
const STEPS: RecordedStep[] = [
  step(1, { element: { name: "Search", controlType: "button" }, assetId: "asset-1" }),
  { ...typed(2, "ORD-42", "Order"), submitKey: "enter" },
  step(3, { element: { name: "Export" }, clickCount: 2, assetId: "asset-3" }),
]
const DATABASE = ["skills", "skillResources", "skillRecordings"] as const

const user = userEvent.setup()
const button = (name: string | RegExp) => screen.findByRole("button", { name })
const press = async (name: string | RegExp) => user.click(await button(name))

/** The native recorder: one recording, which captures `steps`. */
function recordsThese(steps: RecordedStep[]) {
  let id: string | null = null
  const emit = (event: object) =>
    act(() => {
      for (const listener of native.listeners) listener({ ...event, recordingId: id })
    })
  const sealed = () => {
    const made = bundle(steps)
    return { ...made, manifest: { ...made.manifest, recordingId: id ?? "" } }
  }
  const status = () => ({
    recording: id !== null,
    recordingId: id ?? undefined,
    phase: id ? "recording" : undefined,
    stepCount: steps.length,
    startedAt: 1000,
    scope: { kind: "desktop" },
    limits: LIMITS,
    usage: [],
  })
  native.answers = {
    record_status: () => ({ recording: false, stepCount: 0, usage: [] }),
    record_list_recoverable: () => [],
    record_preflight: () => preflightReport(),
    record_start: ({ args }) => {
      id = (args as { recordingId: string }).recordingId
      return status()
    },
    record_stop: sealed,
    record_load_bundle: sealed,
    record_read_asset: ({ assetId }) => ({ assetId, bytes: FRAME }),
  }
  return {
    captures: () => steps.forEach((captured) => emit({ type: "step", step: captured })),
    ends: () => emit({ type: "stopped" }),
  }
}

/** From the closed panel to the review, by way of the recorder. */
async function record(steps = STEPS) {
  const recorder = recordsThese(steps)
  render(<SkillRecorderRoot />)
  act(() => openRecorder("toolbar"))
  await press("Start recording")
  await screen.findByText("Recording — 0 steps")
  recorder.captures()
  await press("Finish")
  // The end is both answered and announced.
  recorder.ends()
  await screen.findByRole("listbox", { name: "Recorded steps" })
}

beforeEach(async () => {
  jest.clearAllMocks()
  __resetControllerForTesting()
  __resetRecorderAvailabilityForTesting()
  setRecorderAvailability({ available: true, pluginId: "p" })
  useRecorderStore.getState().reset()
  native.listeners.clear()
  await Promise.all(DATABASE.map((table) => getDb()[table].clear()))
})

afterEach(() => __resetControllerForTesting())

it("writes a skill from the timeline and saves it", async () => {
  await record()

  // The one open question stands between the review and everything after it.
  expect(await button("Continue")).toBeDisabled()
  await user.click(screen.getByRole("button", { name: "Confirm" }))
  await press("Continue")
  await press("Write it from the timeline instead")

  const text = (await screen.findByLabelText("Skill")) as HTMLTextAreaElement
  expect(text.value).toContain("Order")
  expect(text.value).not.toContain("ORD-42")
  await user.clear(screen.getByLabelText("Name"))
  await user.type(screen.getByLabelText("Name"), "Export an order")

  await press("Continue")
  await press("Save skill")
  await screen.findByText("Saved as disabled")
  expect(toast.success).toHaveBeenCalledWith('Saved "Export an order"')

  const [skill] = await getDb().skills.toArray()
  expect(skill).toMatchObject({ name: "Export an order", status: "disabled", source: "generated" })
  expect(await getDb().skillResources.where("skillId").equals(skill.id).count()).toBe(2)
  const [row] = await getDb().skillRecordings.toArray()
  expect(row).toMatchObject({ status: "saved", skillId: skill.id })
  expect(row.generation).toMatchObject({ provider: "none", stepSeqs: [1, 2, 3] })
  expect(complete).not.toHaveBeenCalled()
})

it("has a model write the skill, asks about its tools, and saves it", async () => {
  complete.mockResolvedValue(
    JSON.stringify({
      name: "Export an order",
      description: "Finds an order and exports it.",
      // Two recorded steps in one, as models write them.
      content: "## Steps\n\n1. Search for the order <!-- from 1, 2 -->\n2. Export <!-- from 3 -->",
      allowedTools: ["Read", "Teleport"],
    })
  )
  await record()
  await user.click(screen.getByRole("button", { name: "Confirm" }))
  await press("Continue")

  const generate = await screen.findByRole("button", { name: "Generate", current: false })
  await waitFor(() => expect(generate).toBeEnabled())
  const transcript = screen.getByText("Transcript").nextElementSibling?.textContent ?? ""
  await user.click(generate)

  // What went out is what was on screen, and the recorded value was in neither.
  expect(await screen.findByLabelText("Name")).toHaveValue("Export an order")
  expect(complete.mock.calls[0][0]).toBe(transcript)
  expect(transcript).toContain("Order")
  expect(transcript).not.toContain("ORD-42")

  expect(await button("Continue")).toBeDisabled()
  await press("Use these tools")
  await press("Continue")
  await press("Save skill")
  await screen.findByText("Saved as disabled")

  const [skill] = await getDb().skills.toArray()
  expect(skill.allowedTools).toEqual(["Read"])
  // Each picture is with the step it was taken at.
  expect(skill.content).toMatch(/1\. Search for the order\n\n +!\[Screenshot of step 1\]/)
  expect(skill.content).toMatch(
    /2\. Export\n\n +!\[Screenshot of step 2\]\(assets\/recording-step-003/
  )
  expect(skill.content).not.toContain("<!--")
})

it("picks a half-reviewed recording up where it was put away", async () => {
  await record()
  await user.click(
    within(screen.getAllByRole("option")[2]).getByRole("button", { name: "Exclude" })
  )
  await user.click(screen.getByRole("button", { name: "Confirm" }))
  await press("Continue")
  await press("Write it from the timeline instead")
  await user.type(await screen.findByLabelText("Name"), "!")
  const name = (screen.getByLabelText("Name") as HTMLInputElement).value
  const [{ id }] = await getDb().skillRecordings.toArray()

  native.answers.record_list_recoverable = () => [
    {
      recordingId: id,
      startedAt: 1000,
      updatedAt: 2000,
      scopeKind: "desktop",
      scopeSummary: "",
      stepCount: 3,
      totalBytes: 1,
      outcome: "completed",
    },
  ]
  await user.click(screen.getAllByRole("button", { name: "Close" })[0])
  await waitFor(() => expect(useRecorderStore.getState().sheetOpen).toBe(false))
  expect(useRecorderStore.getState().recordingId).toBeNull()

  act(() => openRecorder("toolbar"))
  await press("Review it")
  expect(await screen.findByLabelText("Name")).toHaveValue(name)
  await user.click(screen.getByRole("button", { name: /Review/ }))
  expect((await screen.findAllByRole("option"))[2]).toHaveTextContent("Excluded")
  expect(screen.getByText("Confirmed")).toBeInTheDocument()
})
