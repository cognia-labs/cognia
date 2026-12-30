/**
 * @jest-environment jsdom
 */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { LocalAccountRecord } from "@/lib/accounts/account-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))

type DeletionResult = {
  cloudIdentity: { failures: Array<{ step: string; error: string }>; tokensMayRemainLive: boolean }
}
const cleanResult: DeletionResult = { cloudIdentity: { failures: [], tokensMayRemainLive: false } }
const deleteAccountMock = jest.fn<Promise<DeletionResult>, [string, unknown?]>()
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: (selector: (s: { deleteAccount: typeof deleteAccountMock }) => unknown) =>
    selector({ deleteAccount: deleteAccountMock }),
}))

const toastMock = jest.fn()
const toastErrorMock = jest.fn()
const toastWarningMock = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => toastMock(...(args as [])), {
    error: (...args: unknown[]) => toastErrorMock(...(args as [])),
    warning: (...args: unknown[]) => toastWarningMock(...(args as [])),
  }),
}))

import { AccountDangerTab } from "./account-danger-tab"

function account(id: string, displayName: string): LocalAccountRecord {
  return {
    id,
    displayName,
    passwordVerifier: { algorithm: "a", salt: "s", hash: "h", params: {} },
    createdAt: 1,
    updatedAt: 1,
  }
}

const alpha = account("acct_alpha", "Alpha")
const beta = account("acct_beta", "Beta")

beforeEach(() => {
  jest.clearAllMocks()
  deleteAccountMock.mockResolvedValue(cleanResult)
})

function armAndType(name: string) {
  fireEvent.click(screen.getByTestId("account-danger-delete")) // idle → confirming
  fireEvent.change(screen.getByTestId("account-danger-confirm-input"), {
    target: { value: name },
  })
}

describe("AccountDangerTab", () => {
  it("keeps the confirm button disabled until the typed name matches", () => {
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    const confirm = screen.getByTestId("account-danger-delete")
    expect(confirm).toBeDisabled()
    fireEvent.change(screen.getByTestId("account-danger-confirm-input"), {
      target: { value: "Wrong" },
    })
    expect(confirm).toBeDisabled()
    fireEvent.change(screen.getByTestId("account-danger-confirm-input"), {
      target: { value: "Beta" },
    })
    expect(confirm).toBeEnabled()
  })

  it("starts deleting on confirm, shows progress and offers no way back", async () => {
    let finish!: (result: DeletionResult) => void
    deleteAccountMock.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    expect(deleteAccountMock).toHaveBeenCalledTimes(1)
    expect(deleteAccountMock).toHaveBeenCalledWith("acct_beta", {
      replacementAccountId: undefined,
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
    expect(screen.getByRole("status")).toHaveTextContent("deleting:Beta")
    // No undo, no cancel and nothing to press twice.
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(toastMock).not.toHaveBeenCalled()
    await act(async () => finish(cleanResult))
  })

  it("deletes the active account with a replacement", () => {
    render(
      <AccountDangerTab account={alpha} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Alpha")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    expect(deleteAccountMock).toHaveBeenCalledWith("acct_alpha", {
      replacementAccountId: "acct_beta",
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
  })

  it("cancel leaves the account alone", () => {
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByText("cancel"))
    expect(deleteAccountMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("account-danger-delete")).toBeEnabled()
  })

  it("disables deletion of the last account and explains local-only scope (G12)", () => {
    render(<AccountDangerTab account={alpha} accounts={[alpha]} activeAccountId="acct_alpha" />)
    expect(screen.getByTestId("account-danger-delete")).toBeDisabled()
    expect(screen.getByText("deleteBlockedLast")).toBeInTheDocument()
    expect(screen.getByTestId("account-danger-cloud-scope")).toHaveTextContent(
      "deleteCloudScopeNote"
    )
  })

  it.each([
    ["an error", new Error("delete failed"), "delete failed"],
    ["a string", "string boom", "string boom"],
    ["anything else", { code: "x" }, "operationFailed"],
  ])("shows %s in place and lets the user retry", async (_name, reason, shown) => {
    deleteAccountMock.mockRejectedValueOnce(reason)
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    expect(await screen.findByRole("alert")).toHaveTextContent(shown)
    expect(toastErrorMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText("retryDelete"))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await waitFor(() => expect(deleteAccountMock).toHaveBeenCalledTimes(2))
  })

  it("reports a failure through a toast once the tab is gone", async () => {
    let fail!: (reason: unknown) => void
    deleteAccountMock.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)))
    const { unmount } = render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    unmount()
    await act(async () => fail(new Error("cleanup incomplete")))
    expect(toastErrorMock).toHaveBeenCalledWith("cleanup incomplete")
  })
})

describe("cloud identity cleanup after the delete (ADR-0149)", () => {
  it("says nothing extra when the cloud identity cleared cleanly", async () => {
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    await waitFor(() => expect(deleteAccountMock).toHaveBeenCalled())
    expect(toastWarningMock).not.toHaveBeenCalled()
  })

  it("warns which steps failed, and separately that the issuer may still hold a session", async () => {
    deleteAccountMock.mockResolvedValue({
      cloudIdentity: {
        failures: [
          { step: "session", error: "keyring" },
          { step: "binding", error: "registry" },
        ],
        tokensMayRemainLive: true,
      },
    })
    render(
      <AccountDangerTab account={beta} accounts={[alpha, beta]} activeAccountId="acct_alpha" />
    )
    armAndType("Beta")
    fireEvent.click(screen.getByTestId("account-danger-delete"))
    await waitFor(() => expect(toastWarningMock).toHaveBeenCalledTimes(2))
    expect(toastWarningMock).toHaveBeenCalledWith(
      "deleteCloudIdentityIncomplete:cloudIdentityStep.session, cloudIdentityStep.binding"
    )
    expect(toastWarningMock).toHaveBeenCalledWith("deleteTokensMayRemainLive")
    // The delete itself is not an error.
    expect(toastErrorMock).not.toHaveBeenCalled()
  })
})
