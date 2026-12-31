/** @jest-environment jsdom */

import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PersistentProcessRecord } from "@/lib/plugin/persistent-processes/client"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

jest.mock("./process-output", () => ({
  ProcessOutput: ({ record }: { record: PersistentProcessRecord }) => (
    <pre>output of {record.instanceId}</pre>
  ),
}))

import { PersistentProcessList } from "./persistent-process-list"

const show = (...records: PersistentProcessRecord[]) =>
  render(<PersistentProcessList records={records} now={60_000} />)

describe("PersistentProcessList", () => {
  it("is not there without a process", () => {
    expect(show().container).toBeEmptyDOMElement()
  })

  it("says what runs, for whom, where and on which port", () => {
    const rules = { exposure: "network", startTimeoutMs: 1, stdin: "closed" } as const
    show(processRecord({ key: "device-1", rules }))
    const row = within(screen.getByRole("article", { name: "API" }))
    for (const text of ["Running", "demo", "device-1", "/work", "http 41001"]) {
      expect(row.getByText(text)).toBeInTheDocument()
    }
    expect(row.getByText("Open to the network")).toBeInTheDocument()
    expect(row.getByText(/^Started /)).toBeInTheDocument()
    expect(row.getByText("API")).toHaveAttribute("title", "/usr/bin/serve --port=41001")
  })

  it("says why a process ended", () => {
    show(
      processRecord({
        scope: "app",
        root: "/data/demo",
        state: "failed",
        reason: "port_in_use",
        detail: "port 4000",
        endedAt: 3_000,
        exitCode: 1,
      })
    )
    const row = within(screen.getByRole("article"))
    expect(row.getByText("Its port is in use by another program.")).toHaveAttribute(
      "title",
      "port 4000"
    )
    expect(row.getByText("Exit code 1")).toBeInTheDocument()
    expect(row.getByText(/^Ended /)).toBeInTheDocument()
    expect(row.getByText("One for this computer")).toBeInTheDocument()
    expect(row.queryByText("/data/demo")).not.toBeInTheDocument()
  })

  it("does not call an unconfirmed stop an end, and says what is not stored", () => {
    show(
      processRecord({
        state: "failed",
        reason: "stop_unconfirmed",
        endedAt: 3_000,
        unsaved: true,
      })
    )
    expect(screen.getByText(/^Started /)).toBeInTheDocument()
    expect(screen.queryByText(/^Ended /)).not.toBeInTheDocument()
    expect(screen.getByTestId("process-unsaved")).toHaveTextContent("It keeps trying.")
    expect(screen.getByRole("button", { name: "Stop again: API" })).toBeInTheDocument()
  })

  it("shows a process that still waits for its plugin after a restart", () => {
    show(processRecord({ releasedUntil: 90_000 }))
    expect(screen.getByText("Waiting for its plugin")).toBeInTheDocument()
  })

  it("opens the output of one row", async () => {
    const user = userEvent.setup()
    show(processRecord(), processRecord({ instanceId: "i2", label: "Worker" }))
    const toggle = screen.getByRole("button", { name: "Output of Worker" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    await user.click(toggle)
    expect(await screen.findByText("output of i2")).toBeVisible()
    expect(screen.queryByText("output of i1")).not.toBeInTheDocument()
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    await user.click(toggle)
    expect(screen.queryByText("output of i2")).not.toBeInTheDocument()
  })
})
