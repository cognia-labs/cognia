/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, args?: Record<string, unknown>) =>
    args ? `${key}:${JSON.stringify(args)}` : key,
}))

import { MemberCloudDesktopPanel } from "./member-cloud-desktop-panel"

describe("MemberCloudDesktopPanel", () => {
  it("never implies a verified desktop or an available operation without proof", async () => {
    const user = userEvent.setup()
    render(
      <MemberCloudDesktopPanel
        allocationId="alloc_9f2a"
        stage="pending_reconcile"
        quoteTotalLabel="$0.68 USD"
      />
    )
    for (const name of ["freezePause", "disconnectKeepsBilling", "reclaimDestroy"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled()
    }
    expect(screen.getByRole("checkbox")).toBeDisabled()
    await user.click(screen.getByRole("tab", { name: "tabLocalCua" }))
    expect(screen.queryByText("a12Verified")).not.toBeInTheDocument()
    expect(screen.queryByText("a12Tampered")).not.toBeInTheDocument()
    expect(screen.getByText("a12Unknown")).toBeInTheDocument()
  })

  it("separates org cloud desktop, A12 local CUA tamper rejection, and localized platform-ops gate", async () => {
    const user = userEvent.setup()
    const onReclaim = jest.fn()
    render(
      <MemberCloudDesktopPanel
        allocationId="alloc_9f2a"
        stage="pending_reconcile"
        quoteTotalLabel="$0.68 USD"
        cleanupErrorCode="provider_receipt_required"
        a12IntegrityOk={false}
        canAccessPlatformOps
        onReclaimDestroy={onReclaim}
      />
    )

    expect(screen.getByText("stages.pending_reconcile")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("provider_receipt_required")
    const reclaimBtn = screen.getByRole("button", { name: "reclaimDestroy" })
    expect(reclaimBtn).toBeDisabled()
    await user.click(screen.getByRole("checkbox", { name: "quoteConsentLabel" }))
    expect(reclaimBtn).toBeEnabled()
    await user.click(reclaimBtn)
    expect(onReclaim).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("tab", { name: "tabLocalCua" }))
    expect(screen.getByText("a12Tampered")).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: "tabPlatformOps" }))
    expect(screen.getByText("platformOpsGate")).toBeInTheDocument()
    expect(screen.getByText("platformOpsAuthorizedBadge")).toBeInTheDocument()
  })
})
