import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { previewRadarReport } from "@/lib/radar/radar-runner"
import { DEFAULT_RADAR_SETTINGS } from "@cognia/plugin-contract/types/radar/index"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { RadarNewsPreview } from "./radar-news-preview"

jest.mock("@/lib/radar/radar-runner", () => ({ previewRadarReport: jest.fn() }))
const mockPreview = previewRadarReport as jest.Mock
const settings = { ...DEFAULT_RADAR_SETTINGS, onlyWhenNew: false }

const look = async (answer: unknown) => {
  mockPreview.mockResolvedValueOnce(answer)
  await userEvent.click(screen.getByRole("button"))
  return screen.getByRole("status")
}

it("shows what is new by where it is, and that the schedule would report it (G03)", async () => {
  render(<RadarNewsPreview settings={settings} />)
  const status = await look({
    reason: null,
    news: [
      { source: "obligation", count: 2 },
      { source: "saved", count: 7 },
    ],
    coverage: [{ source: "gmail", status: "unavailable", reason: "timeout" }],
  })
  expect(mockPreview).toHaveBeenCalledWith(settings, {
    signal: expect.any(AbortSignal),
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  })
  expect(status).toHaveTextContent("it would make a report")
  expect(status).toHaveTextContent("Your drafts, replies, goals and tasks: 2")
  expect(status).toHaveTextContent("Saved memories and captures: 7")
  expect(status).toHaveTextContent("Gmail could not be read: it did not answer in time")
})

it("says why the schedule would make none, and that nothing is new", async () => {
  render(<RadarNewsPreview settings={settings} />)
  const status = await look({ reason: "unchanged", news: [], coverage: [] })
  expect(status).toHaveTextContent("it would make no report: nothing was new")
  expect(status).toHaveTextContent("Nothing is new since the last report.")
})

// C11
it("drops an answer, and the look for one, once the settings are other ones", async () => {
  const view = render(<RadarNewsPreview settings={settings} />)
  await look({ reason: "unchanged", news: [], coverage: [] })
  view.rerender(<RadarNewsPreview settings={{ ...settings }} />)
  expect(screen.getByRole("status")).toHaveTextContent("Nothing is new")
  view.rerender(<RadarNewsPreview settings={{ ...settings, windowDays: 3 }} />)
  expect(screen.queryByText(/Nothing is new/)).toBeNull()

  mockPreview.mockReturnValueOnce(new Promise(() => {}))
  await userEvent.click(screen.getByRole("button"))
  expect(screen.getByRole("button")).toBeDisabled()
  view.rerender(<RadarNewsPreview settings={settings} />)
  expect(screen.getByRole("button")).toBeEnabled()
  await look({ reason: null, news: [], coverage: [] })
  expect((mockPreview.mock.calls[1][1] as { signal: AbortSignal }).signal.aborted).toBe(true)
})

it("says what went wrong, and drops an answer once it is gone", async () => {
  mockPreview.mockRejectedValueOnce(new Error("database closed"))
  const view = render(<RadarNewsPreview settings={settings} />)
  await userEvent.click(screen.getByRole("button"))
  await waitFor(() =>
    expect(screen.getByRole("status")).toHaveTextContent("Could not look: database closed")
  )
  mockPreview.mockReturnValueOnce(new Promise(() => {}))
  await userEvent.click(screen.getByRole("button"))
  const { signal } = mockPreview.mock.lastCall![1] as { signal: AbortSignal }
  view.unmount()
  expect(signal.aborted).toBe(true)
})
