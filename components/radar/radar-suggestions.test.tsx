/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { getMemory } from "@/lib/db/memories"
import { readRadarObligation } from "@/lib/radar/collect"
import { markRadarReportTold } from "@/lib/db/radar-reports"
import {
  RadarSuggestionNeedsReviewError,
  RadarSuggestionSettledError,
  readSuggestionGrounds,
  reopenRadarSuggestion,
} from "@/lib/radar/suggestions"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { decidePairedSuggestion, readPairedSuggestion } from "@/lib/radar/paired-suggestions"
import {
  RadarSuggestionCard,
  RadarSuggestions,
  RadarSource,
  RadarTaskResults,
} from "./radar-suggestions"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"

const mockDecide = jest.fn()
jest.mock("@/lib/radar/suggestions", () => ({
  ...jest.requireActual("@/lib/radar/suggestions"),
  decideRadarSuggestion: (...args: unknown[]) => mockDecide(...args),
  readSuggestionGrounds: jest.fn(),
  reopenRadarSuggestion: jest.fn(),
}))
jest.mock("@/lib/radar/paired-suggestions", () => ({
  decidePairedSuggestion: jest.fn(async () => undefined),
  readPairedSuggestion: jest.fn(),
}))
jest.mock("@/lib/db/radar-reports", () => ({ markRadarReportTold: jest.fn(async () => undefined) }))
jest.mock("@/lib/db/memories", () => ({ getMemory: jest.fn() }))
jest.mock("@/lib/db/captured-items", () => ({ getCapturedItem: jest.fn() }))
jest.mock("@/lib/radar/collect", () => ({ readRadarObligation: jest.fn() }))
jest.mock("@/lib/scheduler/scheduler-db", () => ({ schedulerDb: { getTaskExecutions: jest.fn() } }))
jest.mock("@/components/scheduler/run-artifact-links", () => ({
  RunArtifactLinks: ({ output }: { output: { goalId: string } }) => <span>{output.goalId}</span>,
}))

const report = {
  id: "r",
  actions: ["Read the source"],
  actionEvidence: [[0]],
  sources: [{ id: "m", source: "memory", at: 1 }],
} as unknown as RadarReport
const guess = { ...report, actionEvidence: undefined } as RadarReport
const button = (name: string) => screen.getByRole("button", { name })

beforeEach(() => {
  jest.clearAllMocks()
  mockDecide.mockResolvedValue(undefined)
  jest.mocked(readSuggestionGrounds).mockResolvedValue("open")
  jest.mocked(getMemory).mockResolvedValue({ status: "active", text: "the memory" } as never)
  jest.mocked(schedulerDb.getTaskExecutions).mockResolvedValue([])
})

describe("deciding", () => {
  it("runs a suggestion that has a source on one press", async () => {
    render(<RadarSuggestions report={report} />)
    expect(await screen.findByText("the memory")).toBeInTheDocument()
    await waitFor(() => expect(button("Accept and run")).toBeEnabled())
    fireEvent.click(button("Accept and run"))
    await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("r", "r:action:0", "accepted", {}))
  })

  // C06
  it.each([
    ["changed", /changed, deleted or partly dealt with/],
    ["unchecked", /in another service/],
  ] as const)("asks for a look first when its grounds are %s", async (grounds, reason) => {
    jest.mocked(readSuggestionGrounds).mockResolvedValue(grounds)
    render(<RadarSuggestions report={report} />)
    expect(await screen.findByText(reason)).toBeInTheDocument()
    fireEvent.click(button("Review and run"))
    expect(mockDecide).not.toHaveBeenCalled()
    expect(screen.getByLabelText("What Cognia should do")).toHaveValue("Read the source")
  })

  it("asks for that look when they changed just before the press", async () => {
    mockDecide.mockRejectedValueOnce(new RadarSuggestionNeedsReviewError("changed"))
    render(<RadarSuggestions report={report} />)
    await waitFor(() => expect(button("Accept and run")).toBeEnabled())
    fireEvent.click(button("Accept and run"))
    expect(await screen.findByLabelText("What Cognia should do")).toHaveValue("Read the source")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  // C08
  it("notes that the person has seen it, unless it is decided", async () => {
    render(<RadarSuggestions report={report} />)
    await waitFor(() => expect(markRadarReportTold).toHaveBeenCalledWith("r"))
  })

  // C02
  it("lets a dismissal be taken back", async () => {
    const suggestions = [{ id: "s", actionIndex: 0, status: "dismissed" as const }]
    render(<RadarSuggestions report={{ ...report, suggestions }} />)
    expect(markRadarReportTold).not.toHaveBeenCalled()
    fireEvent.click(button("Take back"))
    await waitFor(() => expect(reopenRadarSuggestion).toHaveBeenCalledWith("r", "s"))
  })

  // R10
  it("shows the instruction of a suggestion without one for review first", async () => {
    jest.mocked(readSuggestionGrounds).mockResolvedValue("none")
    render(<RadarSuggestions report={guess} />)
    expect(await screen.findByText(/names no source/)).toBeInTheDocument()
    fireEvent.click(button("Review and run"))
    expect(mockDecide).not.toHaveBeenCalled()
    const box = screen.getByLabelText("What Cognia should do")
    expect(box).toHaveValue("Read the source")
    fireEvent.change(box, { target: { value: " " } })
    expect(button("Run this")).toBeDisabled()
    fireEvent.change(box, { target: { value: "Read chapter 3" } })
    fireEvent.click(button("Run this"))
    await waitFor(() =>
      expect(mockDecide).toHaveBeenCalledWith("r", "r:action:0", "accepted", {
        instruction: "Read chapter 3",
      })
    )
  })

  it("can back out of the review, and dismiss without one", async () => {
    jest.mocked(readSuggestionGrounds).mockResolvedValue("none")
    render(<RadarSuggestions report={guess} />)
    fireEvent.click(await screen.findByRole("button", { name: "Review and run" }))
    fireEvent.click(button("Cancel"))
    fireEvent.click(button("Dismiss"))
    await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("r", "r:action:0", "dismissed", {}))
  })

  // R09
  it("offers nothing to run once what it was made for is dealt with", async () => {
    jest.mocked(readSuggestionGrounds).mockResolvedValue("settled")
    render(<RadarSuggestions report={report} />)
    expect(await screen.findByText(/Already dealt with/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Accept and run" })).toBeNull()
    expect(button("Dismiss")).toBeEnabled()
  })

  it("says so when it was dealt with just before the press", async () => {
    mockDecide.mockRejectedValueOnce(new RadarSuggestionSettledError())
    render(<RadarSuggestions report={report} />)
    await waitFor(() => expect(button("Accept and run")).toBeEnabled())
    fireEvent.click(button("Accept and run"))
    expect(await screen.findByRole("alert")).toHaveTextContent(/Already dealt with/)
  })

  it("keeps accepted task links and offers dispatch recovery after failure", async () => {
    render(
      <RadarSuggestions
        report={{
          ...report,
          suggestions: [
            { id: "s", actionIndex: 0, status: "accepted", taskId: "task", dispatchError: "off" },
          ],
        }}
      />
    )
    expect(screen.getByRole("link")).toHaveAttribute("href", "/scheduler?taskId=task")
    fireEvent.click(button("Retry dispatch"))
    await waitFor(() => expect(mockDecide).toHaveBeenCalledWith("r", "s", "accepted", {}))
  })
})

// D04: from a paired device, the Host's suggestions could only be decided at the Host.
describe("a suggestion of the paired Host", () => {
  const decided = jest.fn(async () => undefined)
  const show = () =>
    render(
      <RadarSuggestionCard
        reportId="r"
        suggestion={{ id: "s", status: "pending" }}
        text="Read the source"
        sources={[{ id: "m", source: "memory", at: 1 }]}
        onHost={{ decided }}
      />
    )

  it("shows what the Host says of it, not this device's own rows, and is decided there", async () => {
    jest.mocked(readPairedSuggestion).mockResolvedValue({
      grounds: "open",
      contents: [{ state: "found", text: "the Host's memory" }],
    })
    show()
    expect(await screen.findByText("the Host's memory")).toBeInTheDocument()
    expect(screen.queryByRole("link")).toBeNull()
    fireEvent.click(button("Accept and run"))
    await waitFor(() => expect(decided).toHaveBeenCalled())
    expect(decidePairedSuggestion).toHaveBeenCalledWith("r", "s", "accepted", {})
    expect(mockDecide).not.toHaveBeenCalled()
    expect(getMemory).not.toHaveBeenCalled()
    expect(readSuggestionGrounds).not.toHaveBeenCalled()
    expect(markRadarReportTold).not.toHaveBeenCalled()
  })

  it("asks for a look when the Host could not be asked, and names its refusal", async () => {
    jest.mocked(readPairedSuggestion).mockRejectedValue(new Error("offline"))
    show()
    expect(await screen.findByText(/This source could not be read just now/)).toBeInTheDocument()
    fireEvent.click(button("Review and run"))
    jest.mocked(decidePairedSuggestion).mockRejectedValueOnce(new RadarSuggestionSettledError())
    fireEvent.click(button("Run this"))
    expect(await screen.findByRole("alert")).toHaveTextContent(/Already dealt with/)
    expect(decided).not.toHaveBeenCalled()
  })

  it("has nothing to run once its report is gone", async () => {
    jest.mocked(readPairedSuggestion).mockResolvedValue(null)
    show()
    expect(await screen.findByText(/Already dealt with/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Accept and run" })).toBeNull()
  })
})

describe("a source", () => {
  it("never displays a saved copy after it is deleted", async () => {
    jest.mocked(getMemory).mockResolvedValue(undefined)
    render(<RadarSource source={{ id: "deleted", source: "memory", at: 1 }} />)
    expect(await screen.findByText(/was deleted or archived/)).toBeInTheDocument()
    expect(screen.queryByRole("link")).toBeNull()
  })

  it("tells an obligation that is dealt with from one that could not be read", async () => {
    const source = { id: "draft:d", source: "obligation", at: 1 } as const
    jest.mocked(readRadarObligation).mockResolvedValueOnce({ kind: "draft", detail: "Q4 update" })
    const { unmount } = render(<RadarSource source={source} />)
    expect(await screen.findByText("Draft waiting for your approval")).toBeInTheDocument()
    expect(screen.getByText("Q4 update")).toBeInTheDocument()
    unmount()

    jest.mocked(readRadarObligation).mockResolvedValueOnce(null)
    const settled = render(<RadarSource source={source} />)
    expect(await screen.findByText(/Dealt with since this report/)).toBeInTheDocument()
    settled.unmount()

    jest.mocked(readRadarObligation).mockRejectedValueOnce(new Error("disk"))
    render(<RadarSource source={source} />)
    expect(await screen.findByText(/could not be read just now/)).toBeInTheDocument()
  })

  it("says where an external item can be checked, since no copy is kept (N08)", () => {
    render(<RadarSource source={{ id: "ext:gmail:email:abc", source: "external", at: 1 }} />)
    expect(
      screen.getByText(/Unread mail in Gmail. Cognia keeps no copy; check it there./)
    ).toBeInTheDocument()
  })

  it("is stamped in the app's locale, not the OS default", () => {
    // Swap the global next-intl mock's locale: a Chinese UI on an English OS
    // must still read its dates in Chinese.
    const intl = jest.requireMock("next-intl") as { useLocale: () => string }
    const spy = jest.spyOn(intl, "useLocale").mockReturnValue("zh-CN")
    try {
      const at = Date.UTC(2026, 9, 9, 6, 30)
      const { container } = render(<RadarSource source={{ id: "m", source: "memory", at }} />)
      const time = container.querySelector("time")
      const options = { dateStyle: "medium", timeStyle: "short" } as const
      const zh = new Intl.DateTimeFormat("zh-CN", options).format(at)
      expect(zh).not.toBe(new Intl.DateTimeFormat("en", options).format(at))
      expect(time).toHaveTextContent(zh)
      expect(time).toHaveAttribute("dateTime", new Date(at).toISOString())
    } finally {
      spy.mockRestore()
    }
  })
})

it("links the goal output from the same persisted scheduler task", async () => {
  jest
    .mocked(schedulerDb.getTaskExecutions)
    .mockResolvedValue([{ output: { goalId: "goal-to-review" } }] as never)
  render(<RadarTaskResults taskId="task" />)
  expect(await screen.findByText("goal-to-review")).toBeInTheDocument()
})
