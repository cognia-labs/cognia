import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { DictationCapture } from "./dictation-capture"
const mockStart = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async () => ({ dictation: { start: mockStart } }),
}))
jest.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }))
const props = {
  source: "local" as const,
  language: "zh-CN",
  deviceId: "mic",
  label: "start",
  disabled: false,
  className: "",
  onListeningChange: jest.fn(),
  onInterim: jest.fn(),
  onTranscription: jest.fn(),
  onDictationEnd: jest.fn(),
  onError: jest.fn(),
}
const abort = jest.fn()
const stop = jest.fn()
beforeEach(() => {
  jest.clearAllMocks()
  mockStart.mockResolvedValue({ stop, abort })
})
it("shows local previews and commits only the final transcript", async () => {
  stop.mockResolvedValue("confirmed")
  render(<DictationCapture {...props} />)
  fireEvent.click(screen.getByRole("button"))
  await waitFor(() => expect(mockStart).toHaveBeenCalled())
  const request = mockStart.mock.calls[0][0]
  expect(request).toMatchObject({ source: "local", language: "zh-CN", deviceId: "mic" })
  act(() => request.onInterim("live"))
  expect(props.onInterim).toHaveBeenCalledWith("live")
  expect(props.onTranscription).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button"))
  await waitFor(() => expect(props.onTranscription).toHaveBeenCalledWith("confirmed"))
  expect(props.onDictationEnd).toHaveBeenCalledTimes(1)
  expect(props.onListeningChange).toHaveBeenLastCalledWith(false)
})
it("discards startup and releases the microphone on unmount", async () => {
  let resolve!: (session: unknown) => void
  mockStart.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    })
  )
  const view = render(<DictationCapture {...props} />)
  fireEvent.click(screen.getByRole("button"))
  await waitFor(() => expect(mockStart).toHaveBeenCalled())
  view.unmount()
  await act(async () => resolve({ stop, abort }))
  expect(abort).toHaveBeenCalled()
  expect(mockStart.mock.calls[0][0].signal.aborted).toBe(true)
  expect(props.onTranscription).not.toHaveBeenCalled()
})
it("ignores a file provider that returns after focus moved to Live Voice", async () => {
  let resolve!: (s: string) => void
  stop.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r
    })
  )
  const view = render(<DictationCapture {...props} source="provider" />)
  fireEvent.click(screen.getByRole("button"))
  await waitFor(() => expect(mockStart).toHaveBeenCalled())
  fireEvent.click(screen.getByRole("button"))
  expect(stop).toHaveBeenCalled()
  view.rerender(<DictationCapture {...props} source="provider" disabled />)
  await act(async () => resolve("late"))
  expect(props.onTranscription).not.toHaveBeenCalled()
  expect(props.onDictationEnd).not.toHaveBeenCalled()
})
