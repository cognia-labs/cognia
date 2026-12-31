/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { PersistentProcessError } from "@/lib/plugin/persistent-processes/client"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

const mockControls = {
  mayRestartProcess: jest.fn(),
  openProcessPage: jest.fn(),
  processPageUrl: jest.fn(),
  restartProcess: jest.fn(),
  stopProcess: jest.fn(),
}
jest.mock("@/lib/plugin/persistent-processes/controls", () => ({
  mayRestartProcess: (...args: unknown[]) => mockControls.mayRestartProcess(...args),
  openProcessPage: (...args: unknown[]) => mockControls.openProcessPage(...args),
  processPageUrl: (...args: unknown[]) => mockControls.processPageUrl(...args),
  restartProcess: (...args: unknown[]) => mockControls.restartProcess(...args),
  stopProcess: (...args: unknown[]) => mockControls.stopProcess(...args),
}))
const mockError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => mockError(text) } }))

import { ProcessActions } from "./process-actions"

const button = (name: string) => screen.queryByRole("button", { name: `${name}: API` })

beforeEach(() => {
  jest.resetAllMocks()
  mockControls.mayRestartProcess.mockReturnValue(true)
  mockControls.processPageUrl.mockReturnValue("http://127.0.0.1:41001/")
})

describe("ProcessActions", () => {
  it("offers what a running process can do", async () => {
    const user = userEvent.setup()
    const record = processRecord()
    render(<ProcessActions record={record} label="API" />)
    await user.click(button("Open in the side browser")!)
    expect(mockControls.openProcessPage).toHaveBeenCalledWith("http://127.0.0.1:41001/")
    await user.click(button("Restart")!)
    expect(mockControls.restartProcess).toHaveBeenCalledWith(record)
    await user.click(button("Stop")!)
    expect(mockControls.stopProcess).toHaveBeenCalledWith(record)
  })

  it("offers nothing that cannot work", () => {
    mockControls.mayRestartProcess.mockReturnValue(false)
    mockControls.processPageUrl.mockReturnValue(undefined)
    render(<ProcessActions record={processRecord({ state: "exited" })} label="API" />)
    expect(screen.queryAllByRole("button")).toHaveLength(0)
  })

  it("offers to stop again what may still run", async () => {
    const user = userEvent.setup()
    const record = processRecord({ state: "failed", reason: "stop_unconfirmed" })
    render(<ProcessActions record={record} label="API" />)
    mockControls.stopProcess.mockRejectedValueOnce(
      new PersistentProcessError("stop_unconfirmed", "pid 77")
    )
    await user.click(button("Stop again")!)
    expect(mockControls.stopProcess).toHaveBeenCalledWith(record)
    expect(mockError).toHaveBeenCalledWith(
      "Could not stop API: Cognia could not confirm that it ended. It may still be running."
    )
  })

  it("waits for a stop that is under way", () => {
    render(<ProcessActions record={processRecord({ state: "stopping" })} label="API" />)
    expect(button("Stop")).toBeDisabled()
    expect(button("Restart")).toBeDisabled()
  })

  it("takes the way of the panel to restart, and one at a time", async () => {
    const user = userEvent.setup()
    mockControls.mayRestartProcess.mockReturnValue(false)
    let done = () => {}
    const onRestart = jest.fn(() => new Promise<void>((resolve) => (done = resolve)))
    render(<ProcessActions record={processRecord()} label="API" onRestart={onRestart} />)
    await user.click(button("Restart")!)
    expect(onRestart).toHaveBeenCalledTimes(1)
    expect(button("Stop")).toBeDisabled()
    done()
    await waitFor(() => expect(button("Stop")).toBeEnabled())
  })

  it("says why it failed, but not that the user said no", async () => {
    const user = userEvent.setup()
    render(<ProcessActions record={processRecord()} label="API" />)
    mockControls.restartProcess.mockRejectedValueOnce(
      new PersistentProcessError("approval_declined", "")
    )
    await user.click(button("Restart")!)
    expect(mockError).not.toHaveBeenCalled()
    mockControls.restartProcess.mockRejectedValueOnce(
      new PersistentProcessError("port_in_use", "4000")
    )
    await user.click(button("Restart")!)
    expect(mockError).toHaveBeenCalledWith(
      "Could not restart API: Its port is in use by another program."
    )
  })
})
