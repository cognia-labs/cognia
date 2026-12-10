/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

const trustWorkspaceRootMock = jest.fn()
jest.mock("@/lib/workspace/trust-actions", () => ({
  trustWorkspaceRoot: (...args: unknown[]) => trustWorkspaceRootMock(...args),
}))

import { WorkspaceTrustDialog } from "./workspace-trust-dialog"

beforeEach(() => {
  trustWorkspaceRootMock.mockReset()
})

describe("WorkspaceTrustDialog (F08)", () => {
  it("trusts the workspace root and resolves true on success", async () => {
    trustWorkspaceRootMock.mockResolvedValueOnce({ restricted: false })
    const onResolved = jest.fn()
    render(
      <WorkspaceTrustDialog
        workspacePath="/repo/app"
        pendingActions={["hooks"]}
        onResolved={onResolved}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "trust" }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(true))
    expect(trustWorkspaceRootMock).toHaveBeenCalledWith("/repo/app")
    expect(screen.queryByTestId("workspace-trust-error")).not.toBeInTheDocument()
  })

  it("shows an inline error alert instead of throwing an unhandled rejection when Host refuses", async () => {
    trustWorkspaceRootMock.mockRejectedValueOnce(new Error("Host trust write refused"))
    const onResolved = jest.fn()
    render(
      <WorkspaceTrustDialog
        workspacePath="/repo/app"
        pendingActions={["tools"]}
        onResolved={onResolved}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "trust" }))
    expect(await screen.findByTestId("workspace-trust-error")).toHaveTextContent(
      "Host trust write refused"
    )
    expect(onResolved).not.toHaveBeenCalled()
  })
})
