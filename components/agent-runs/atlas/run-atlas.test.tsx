/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { atlasApprovalFixture, atlasSourceFixture, minute } from "./atlas-fixture"
import { RunAtlas, type RunAtlasProps } from "./run-atlas"

const mockMaterial = jest.fn()
jest.mock("@/hooks/agent-runs/use-run-collaboration", () => ({
  useRunMaterial: (...args: unknown[]) => mockMaterial(...args),
}))
let mockWidth = 900
jest.mock("@/hooks/use-element-width", () => ({ useElementWidth: () => mockWidth }))
const mockOpen = jest.fn()
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (url: string) => mockOpen(url) }))

const atlas = (
  props: Partial<Omit<RunAtlasProps, "source">> & { source?: RunCollaborationSource } = {}
) => <RunAtlas runId="execution:team:run-1" source={atlasSourceFixture()} {...props} />
const open = (props: Parameters<typeof atlas>[0] = {}) => render(atlas(props))
const choose = (view: string) => fireEvent.click(screen.getByRole("radio", { name: view }))
const inspector = () => within(screen.getByTestId("atlas-inspector"))

beforeEach(() => {
  mockWidth = 900
  mockMaterial.mockReset().mockReturnValue({ status: "loading" })
  mockOpen.mockReset()
})

describe("the island map", () => {
  it("shows each stage, who is where, and what the run is linked to", async () => {
    open()
    await screen.findByTestId("atlas-map")
    for (const name of [
      "Reproduce: Done, 1/1 done",
      "Fix: In progress, 0/1 done",
      "Verify: Waiting for other tasks, 0/1 done",
      "Renderer: Working, on “Fix the font loading”",
      "Tester: Idle",
      "Before this run: Triage, Done",
      "After this run: Reviewer, Waiting for approval",
    ])
      expect(screen.getByRole("button", { name })).toBeInTheDocument()
  })

  it("opens a stage, walks to its task and to the task's member", async () => {
    open()
    fireEvent.click(await screen.findByRole("button", { name: /^Fix:/ }))
    fireEvent.click(inspector().getByRole("button", { name: /Fix the font loading/ }))
    expect(inspector().getByText(/Runs on/)).toBeInTheDocument()
    expect(
      inspector().getByText("“Fix the font loading” passed from Front end to Renderer.")
    ).toBeInTheDocument()
    fireEvent.click(inspector().getByRole("button", { name: "Renderer" }))
    expect(screen.getByRole("region", { name: "Details of Renderer" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Close details" }))
    expect(screen.queryByTestId("atlas-inspector")).not.toBeInTheDocument()
  })

  it("leads to a linked run, and offers no link before there is one", async () => {
    open()
    fireEvent.click(await screen.findByRole("button", { name: /Triage/ }))
    expect(inspector().getByRole("link", { name: "Open that run" })).toHaveAttribute(
      "href",
      "/agent-runs?run=bot-run"
    )
    fireEvent.click(screen.getByRole("button", { name: /Reviewer/ }))
    expect(inspector().getByText("Check the patch")).toBeInTheDocument()
    expect(inspector().queryByRole("link")).not.toBeInTheDocument()
  })

  it("writes tokens beside the islands when asked, and marks what was not reported", async () => {
    open()
    const reproduce = await screen.findByRole("button", { name: /^Reproduce:/ })
    expect(reproduce).not.toHaveTextContent("2.1K")
    fireEvent.click(screen.getByRole("button", { name: "Tokens" }))
    expect(reproduce).toHaveTextContent("at least 2.1K tokens")
  })
})

describe("the other views", () => {
  it("keep what is selected", async () => {
    open()
    await screen.findByTestId("atlas-map")
    choose("List")
    const row = screen.getByRole("button", { name: "Run the export samples" })
    fireEvent.click(row)
    expect(row).toHaveAttribute("aria-pressed", "true")
    choose("Dependencies")
    const node = await screen.findByRole("button", {
      name: "Run the export samples: Waiting for other tasks, Nobody yet",
    })
    expect(node).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("atlas-inspector")).toBeInTheDocument()
  })

  it("the timeline has a lane per member who worked, and each start on its own", () => {
    open({ initialView: "timeline" })
    expect(
      screen.getByRole("button", {
        name: /Reproduce the blank page, start 1, failed, 2026-12-23T09:01:00.000Z to 2026-12-23T09:03:00.000Z/,
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /Reproduce the blank page, start 2, finished/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /Fix the font loading, start 1, since/ })
    ).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Lead" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeEnabled()
  })

  it("the list is cards in a narrow pane", () => {
    mockWidth = 360
    open({ initialView: "list" })
    expect(screen.getByTestId("atlas-list").tagName).toBe("UL")
    expect(screen.getByText("Waiting for Fix the font loading")).toBeInTheDocument()
  })

  it("brings the details into sight in a narrow pane, where they follow the view", () => {
    const scrolled = jest.fn()
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      const { unmount } = open({ initialView: "list" })
      fireEvent.click(screen.getAllByRole("button", { name: /^Fix the font loading/ })[0])
      expect(scrolled).not.toHaveBeenCalled()
      unmount()
      mockWidth = 350
      open({ initialView: "list" })
      fireEvent.click(screen.getAllByRole("button", { name: /^Fix the font loading/ })[0])
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect(scrolled.mock.contexts[0]).toContainElement(screen.getByTestId("atlas-inspector"))
      expect(screen.getByRole("button", { name: "Tokens" })).not.toHaveTextContent("Tokens")
    } finally {
      Element.prototype.scrollIntoView = before
    }
  })
})

describe("finding", () => {
  it("narrows by text, member and state", () => {
    open({ initialView: "list" })
    const rows = () =>
      within(screen.getByTestId("atlas-list"))
        .getAllByRole("button")
        .map((button) => button.textContent)
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "font" } })
    expect(rows()).toEqual(["Fix the font loading"])
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } })
    expect(screen.getByText("No task matches.")).toBeInTheDocument()
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } })
    fireEvent.click(screen.getByRole("button", { name: "Held up" }))
    expect(rows()).toEqual(["Run the export samples"])
    fireEvent.click(screen.getByRole("button", { name: "Handed over" }))
    expect(rows()).toEqual(["Fix the font loading"])
    fireEvent.click(screen.getByRole("button", { name: "Handed over" }))
    expect(rows()).toHaveLength(3)
  })
})

describe("the replay", () => {
  afterEach(() => jest.useRealTimers())

  it("shows how the run stood, and returns to the present", () => {
    open({ initialView: "list" })
    const slider = screen.getByRole("slider", { name: "Replay" })
    expect(slider).toHaveAttribute("aria-valuetext", "Now")
    fireEvent.change(slider, { target: { value: "0" } })
    expect(slider).toHaveAttribute("aria-valuetext", "2026-12-23T09:00:00.000Z")
    expect(screen.getByText("Ready 1")).toBeInTheDocument()
    expect(screen.getByTestId("atlas-latest")).toHaveTextContent("The run started with 3 tasks.")
    fireEvent.click(screen.getByRole("button", { name: "Back to now" }))
    expect(screen.getByText("Done 1")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Back to now" })).not.toBeInTheDocument()
  })

  it("plays from the start to the present and stops there", async () => {
    jest.useFakeTimers()
    open({ initialView: "list" })
    fireEvent.click(screen.getByRole("button", { name: "Play from the start" }))
    expect(screen.getByText("Ready 1")).toBeInTheDocument()
    for (let step = 0; step < 10; step += 1) await act(() => jest.advanceTimersByTimeAsync(700))
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "Now")
    expect(screen.getByRole("button", { name: "Play from the start" })).toBeInTheDocument()
  })

  it("keeps the moment when more of the run arrives", () => {
    const { rerender } = open({ initialView: "list" })
    fireEvent.change(screen.getByRole("slider"), { target: { value: "1" } })
    const at = screen.getByRole("slider").getAttribute("aria-valuetext")
    const source = atlasSourceFixture()
    rerender(
      atlas({
        initialView: "list",
        source: {
          ...source,
          events: [
            ...source.events,
            { kind: "control", sequence: 99, at: Date.UTC(2026, 11, 23, 9, 9), action: "pause" },
          ],
        },
      })
    )
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", at)
  })
})

describe("results", () => {
  const openFirstTask = () => {
    open({ initialView: "list" })
    fireEvent.click(screen.getByRole("button", { name: "Reproduce the blank page" }))
  }

  it("open as text in place, or at their address", () => {
    mockMaterial.mockReturnValue({ status: "ready", text: "One page, one font", truncated: true })
    openFirstTask()
    fireEvent.click(inspector().getByRole("button", { name: /Smallest sample/ }))
    const dialog = within(screen.getByRole("dialog"))
    expect(dialog.getByText("One page, one font")).toBeInTheDocument()
    expect(dialog.getByText(/^Shortened/)).toBeInTheDocument()
    expect(mockMaterial).toHaveBeenCalledWith("execution:team:run-1", "e1")
    fireEvent.click(dialog.getByRole("button", { name: /close/i }))
    fireEvent.click(inspector().getByRole("button", { name: /Sample file/ }))
    expect(mockOpen).toHaveBeenCalledWith("https://example.com/pull/1")
  })

  it.each([
    ["absent", /cannot be shown as text/],
    ["failed", /could not be read/],
  ])("say when the content is %s", (status, message) => {
    mockMaterial.mockReturnValue({ status })
    openFirstTask()
    fireEvent.click(inspector().getByRole("button", { name: /Smallest sample/ }))
    expect(screen.getByText(message)).toBeInTheDocument()
  })

  it("tell what failed, and the words and fate of a message", () => {
    openFirstTask()
    expect(inspector().getByText("No sample")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Fix the font loading" }))
    expect(inspector().getByText("The sample is attached", { exact: false })).toBeInTheDocument()
    expect(inspector().getByText("Delivered")).toBeInTheDocument()
  })
})

describe("around the run", () => {
  it("states what it cost, alone and with everything linked to it", () => {
    open({ initialView: "list" })
    expect(screen.getByText(/^Usage: at least 2.1K tokens, limit 20K/)).toBeInTheDocument()
    expect(
      screen.getByText("Everything linked to it: at least 3.3K tokens, 0.12")
    ).toBeInTheDocument()
  })

  it("opens where the tokens went, when each call is on record", () => {
    const totals = { calls: 3, unmeasured: 0, tokens: 4_000, cacheRead: 0, cacheWritten: 0 }
    open({
      initialView: "list",
      source: atlasSourceFixture({
        calls: {
          ...totals,
          wholeTurns: 0,
          phases: [{ ...totals, phase: "work" }],
          members: [],
          tasks: [{ ...totals, taskId: "t2" }],
          models: [],
        },
      }),
    })
    // Counted as it happens: the task is still being worked on.
    const usage = screen.getByRole("button", { name: /^Usage: 4K tokens, limit 20K/ })
    fireEvent.click(usage)
    expect(usage).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("region", { name: "Details of Usage" })).toHaveTextContent(
      "By kind of work"
    )
    fireEvent.click(usage)
    expect(screen.queryByTestId("atlas-inspector")).not.toBeInTheDocument()
  })

  it("points at the question that is open", () => {
    const onAttend = jest.fn()
    open({ initialView: "list", approvals: [atlasApprovalFixture], onAttend })
    // Said once: the link stands in for the count of the same thing.
    expect(screen.queryByText("Needs you 1")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "1 questions wait for you" }))
    expect(onAttend).toHaveBeenCalled()
  })

  it("counts it with the other states where there is nowhere to lead", () => {
    open({ initialView: "list", approvals: [atlasApprovalFixture] })
    expect(screen.getByText("Needs you 1")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /wait for you/ })).not.toBeInTheDocument()
  })

  it("says when it is out of date or incomplete", () => {
    const { rerender } = open({ initialView: "list", stale: true })
    expect(screen.getByRole("status")).toHaveTextContent("The Host is not answering")
    rerender(
      atlas({
        initialView: "list",
        source: atlasSourceFixture({ board: { tasks: [], members: [] } }),
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent("before plans were recorded")
  })

  it("fills the screen and comes back with everything as it was", async () => {
    open({ initialView: "list" })
    fireEvent.click(screen.getByRole("button", { name: "Fix the font loading" }))
    fireEvent.click(screen.getByRole("button", { name: "Fill the screen" }))
    const dialog = within(screen.getByRole("dialog"))
    expect(dialog.getByText("Fix the blank page in the PDF export")).toBeInTheDocument()
    expect(dialog.getByTestId("atlas-inspector")).toBeInTheDocument()
    fireEvent.click(dialog.getByRole("button", { name: "Leave full screen" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(screen.getByTestId("atlas-inspector")).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Fill the screen" })).toHaveFocus()
    )
  })

  it("leaves the full screen for the question, and hands the focus over", async () => {
    const question = document.body.appendChild(document.createElement("button"))
    open({
      initialView: "list",
      approvals: [atlasApprovalFixture],
      onAttend: () => question.focus(),
    })
    fireEvent.click(screen.getByRole("button", { name: "Fill the screen" }))
    const dialog = within(screen.getByRole("dialog"))
    fireEvent.click(dialog.getByRole("button", { name: /wait for you/ }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    // Radix returns the focus a moment later, unless told otherwise.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(question).toHaveFocus()
    question.remove()
  })

  it("says so while nothing has been planned", async () => {
    const empty = atlasSourceFixture({ events: [], attempts: [], docks: [] })
    open({ source: empty })
    expect(screen.getByText("No tasks yet.")).toBeInTheDocument()
    expect(screen.getByText("Nothing has happened yet.")).toBeInTheDocument()
    expect(screen.queryByRole("slider")).not.toBeInTheDocument()
  })
})

describe("giving a task to another member", () => {
  const onGive: RunAtlasProps["onGive"] = async () => ({ ok: true })
  const openTask = (props: Parameters<typeof atlas>[0]) => {
    open({ initialView: "list", onGive, ...props })
    fireEvent.click(screen.getAllByRole("button", { name: /Run the export samples/ })[0])
  }

  it("is there while the run works", () => {
    openTask({})
    expect(inspector().getByRole("combobox")).toBeInTheDocument()
  })

  it.each([
    ["is over", { source: atlasSourceFixture() }],
    ["is no longer answering", { stale: true }],
  ])("is not there when the run %s", (name, props) => {
    const { source } = props as { source?: RunCollaborationSource }
    openTask(
      source ? { source: { ...source, run: { ...source.run, completedAt: minute(9) } } } : props
    )
    expect(inspector().queryByRole("combobox")).not.toBeInTheDocument()
  })
})
