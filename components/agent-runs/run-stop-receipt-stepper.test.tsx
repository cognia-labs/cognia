/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { RunStopReceiptStepper } from "./run-stop-receipt-stepper"

describe("RunStopReceiptStepper", () => {
  it("keeps quota held while Worker is unreachable and enforces disabled private content view for admins", () => {
    const onReclaim = jest.fn()
    render(
      <RunStopReceiptStepper
        resourceRef="res_91f0a2c8"
        stopRequestedAt="14:28:01"
        channelsIsolated
        workerConfirmed={false}
        workerLost
        quotaReleased={false}
        heldCpuMillis={1000}
        heldMemoryMib={2048}
        adminMinimalProjection
        onReclaimCompute={onReclaim}
      />
    )

    expect(screen.getByText("stageWorkerLost")).toBeInTheDocument()
    expect(
      screen.getByText('stageQuotaHeld:{"cpuMillis":1000,"memoryMib":2048}')
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "adminViewContentForbidden" })).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "adminReclaim" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "reclaimConfirmAction" }))
    expect(onReclaim).toHaveBeenCalledWith("notify_5m")
  })
})
