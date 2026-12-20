/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { RunStopReceiptStepper } from "./run-stop-receipt-stepper"

describe("RunStopReceiptStepper", () => {
  it("keeps quota held while Worker is unreachable and enforces disabled private content view for admins", async () => {
    const user = userEvent.setup()
    const onReclaim = jest.fn()
    render(
      <RunStopReceiptStepper
        receipt={{
          resourceRef: "res_91f0a2c8",
          stopRequestedAt: "14:28:01",
          channelsIsolated: true,
          workerConfirmed: false,
          workerLost: true,
          quotaReleased: false,
          heldCpuMillis: 1000,
          heldMemoryMib: 2048,
        }}
        viewerRole="org_admin_default"
        onReclaimCompute={onReclaim}
      />
    )

    expect(screen.getByText("stageWorkerLost")).toBeInTheDocument()
    expect(
      screen.getByText('stageQuotaHeld:{"cpuMillis":1000,"memoryMib":2048}')
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "adminViewContentForbidden" })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "adminReclaim" }))
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "reclaimConfirmAction" }))
    expect(onReclaim).toHaveBeenCalledWith("notify_5m")
  })
})
