/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { MemberCloudDesktopPanel } from "./member-cloud-desktop-panel"

describe("MemberCloudDesktopPanel", () => {
  it("separates org cloud desktop, A12 local CUA tamper rejection, and platform-ops gate", () => {
    const onReclaim = jest.fn()
    render(
      <MemberCloudDesktopPanel
        allocationId="alloc_9f2a"
        stage="pending_reconcile"
        quoteTotalLabel="$0.68 USD"
        cleanupErrorCode="provider_receipt_required"
        a12IntegrityOk={false}
        onReclaimDestroy={onReclaim}
      />
    )

    expect(screen.getByRole("alert")).toHaveTextContent("provider_receipt_required")
    const reclaimBtn = screen.getByRole("button", { name: "reclaimDestroy" })
    expect(reclaimBtn).toBeDisabled()
    fireEvent.click(screen.getByRole("checkbox"))
    expect(reclaimBtn).toBeEnabled()
    fireEvent.click(reclaimBtn)
    expect(onReclaim).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("tab", { name: "tabLocalCua" }))
    expect(screen.getByText("a12Tampered")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("tab", { name: "tabPlatformOps" }))
    expect(screen.getByText("platformOpsGate")).toBeInTheDocument()
  })
})
