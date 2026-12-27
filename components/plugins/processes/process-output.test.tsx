/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react"

import type { OutputTail } from "@/lib/plugin/persistent-processes/output-tail"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

const mockRead = jest.fn<Promise<OutputTail>, [string, OutputTail | undefined]>()
jest.mock("@/lib/plugin/persistent-processes/output-tail", () => ({
  readOutputTail: (id: string, tail?: OutputTail) => mockRead(id, tail),
}))

import { ProcessOutput } from "./process-output"

const tail = (text: string, cut = false): OutputTail => ({ text, cut, nextOffset: text.length })
const later = (ms: number) => act(async () => jest.advanceTimersByTimeAsync(ms))
const shown = () => screen.getByTestId("process-output")

beforeEach(() => {
  jest.useFakeTimers()
  mockRead.mockReset().mockResolvedValue(tail("one\n"))
})
afterEach(() => jest.useRealTimers())

describe("ProcessOutput", () => {
  it("follows a running process from where it left off", async () => {
    render(<ProcessOutput record={processRecord()} label="API" />)
    await later(0)
    expect(shown()).toHaveTextContent("one")
    expect(shown()).toHaveAccessibleName("Output of API")
    mockRead.mockResolvedValue(tail("one\ntwo\n", true))
    await later(1_000)
    expect(mockRead).toHaveBeenLastCalledWith("i1", tail("one\n"))
    expect(shown()).toHaveTextContent("two")
    expect(screen.getByText("Older output is gone.")).toBeInTheDocument()
  })

  it("reads the last lines of a process that ended, and then stops", async () => {
    const { rerender } = render(<ProcessOutput record={processRecord()} label="API" />)
    await later(0)
    mockRead.mockResolvedValue(tail("one\nlast\n"))
    rerender(<ProcessOutput record={processRecord({ state: "exited" })} label="API" />)
    await later(0)
    expect(shown()).toHaveTextContent("last")
    mockRead.mockClear()
    await later(5_000)
    expect(mockRead).not.toHaveBeenCalled()
  })

  it("starts over with the log of the next start", async () => {
    const { rerender } = render(<ProcessOutput record={processRecord()} label="API" />)
    await later(0)
    rerender(<ProcessOutput record={processRecord({ jobId: "job-2" })} label="API" />)
    await later(0)
    expect(mockRead).toHaveBeenLastCalledWith("i1", undefined)
  })

  it("reads nothing while it is out of sight", async () => {
    const { rerender } = render(
      <ProcessOutput record={processRecord()} label="API" visible={false} />
    )
    await later(3_000)
    expect(mockRead).not.toHaveBeenCalled()
    rerender(<ProcessOutput record={processRecord()} label="API" />)
    await later(0)
    expect(mockRead).toHaveBeenCalledTimes(1)
  })

  it("says that there is nothing, or that it could not be read, and tries again", async () => {
    mockRead.mockResolvedValue(tail(""))
    render(<ProcessOutput record={processRecord()} label="API" />)
    await later(0)
    expect(screen.getByText("No output yet.")).toBeInTheDocument()
    mockRead.mockRejectedValueOnce(new Error("gone"))
    await later(1_000)
    expect(screen.getByRole("alert")).toHaveTextContent("Could not read the output: gone")
    await later(1_000)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
