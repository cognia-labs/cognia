import { selectOption } from "@/lib/testing/select-option"
/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { AccountSummary } from "@cognia/plugin-contract/types/subscription/index"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const inspectReferencesMock = jest.fn()
jest.mock("@/lib/subscription/core/account-lifecycle", () => ({
  inspectProviderAccountReferences: (...args: unknown[]) => inspectReferencesMock(...args),
}))

import { RemoveDialog, RenameDialog } from "./account-dialogs"

function summary(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "a1",
    provider: "opencode",
    variant: "opencode-zen",
    expiresAtMs: 0,
    createdAtMs: 0,
    lastUsedAtMs: 0,
    authMode: "api_key",
    credentialSource: "managed",
    health: "ready",
    isExternal: false,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  inspectReferencesMock.mockResolvedValue({
    sessions: [],
    characters: [],
    isDefault: false,
    isActive: false,
  })
})

it("renames and supports clearing a custom label", async () => {
  const onSubmit = jest.fn(async () => undefined)
  const user = userEvent.setup()
  render(
    <RenameDialog account={summary({ label: "Work" })} onClose={() => {}} onSubmit={onSubmit} />
  )

  await user.clear(screen.getByLabelText("renameLabel"))
  await user.click(screen.getByText("confirm"))

  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(null))
})

it("previews references and migrates them to an explicit replacement", async () => {
  inspectReferencesMock.mockResolvedValue({
    sessions: [{ id: "s1", title: "Chat" }],
    characters: [{ id: "c1", name: "Assistant" }],
    isDefault: true,
    isActive: true,
  })
  const onConfirm = jest.fn(async () => undefined)
  const user = userEvent.setup()
  render(
    <RemoveDialog
      provider="opencode"
      account={summary({ id: "a1", label: "Old" })}
      accounts={[summary({ id: "a1" }), summary({ id: "a2", label: "New" })]}
      onClose={() => {}}
      onConfirm={onConfirm}
    />
  )

  expect(await screen.findByText("referenceSummary")).toBeInTheDocument()
  expect(screen.getByText("activeReference")).toBeInTheDocument()
  expect(screen.getByText("defaultReference")).toBeInTheDocument()
  // Nobody is chosen on the user's behalf.
  expect(screen.getByLabelText("replacementLabel")).toHaveValue("")
  expect(screen.getByText("removeConfirm")).toBeDisabled()
  await selectOption(screen.getByLabelText("replacementLabel"), "a2")
  await user.click(screen.getByText("removeConfirm"))

  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith("a2", false))
})

it("explains that unlinking an external OpenCode credential is local only", async () => {
  const user = userEvent.setup()
  const onConfirm = jest.fn(async () => undefined)
  render(
    <RemoveDialog
      provider="opencode"
      account={summary({ variant: "opencode-discovered", isExternal: true })}
      accounts={[summary({ variant: "opencode-discovered", isExternal: true })]}
      onClose={() => {}}
      onConfirm={onConfirm}
    />
  )

  expect(screen.getByText("unlinkDialogBody")).toBeInTheDocument()
  await waitFor(() => expect(screen.getByText("unlinkConfirm")).toBeEnabled())
  await user.click(screen.getByText("unlinkConfirm"))
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(null, false))
})

describe("signing out at the provider", () => {
  const codex = (over: Partial<AccountSummary> = {}) =>
    summary({ provider: "codex", variant: "codex", authMode: "chatgpt", ...over })
  const open = (account: AccountSummary, onConfirm = jest.fn(async () => undefined)) => {
    render(
      <RemoveDialog
        provider={account.provider}
        account={account}
        accounts={[account]}
        onClose={() => {}}
        onConfirm={onConfirm}
      />
    )
    return onConfirm
  }

  it("removes from this device only unless the user asks for more", async () => {
    const user = userEvent.setup()
    const onConfirm = open(codex())
    expect(screen.getByRole("checkbox")).not.toBeChecked()
    expect(screen.getByText("removeDialogBody")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText("removeConfirm")).toBeEnabled())
    await user.click(screen.getByText("removeConfirm"))
    expect(onConfirm).toHaveBeenCalledWith(null, false)
  })

  it("says so and passes it on when the user does", async () => {
    const user = userEvent.setup()
    const onConfirm = open(codex())
    await user.click(screen.getByLabelText("signOutRemotelyLabel"))
    expect(screen.getByText("removeAndSignOutDialogBody")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText("removeConfirm")).toBeEnabled())
    await user.click(screen.getByText("removeConfirm"))
    expect(onConfirm).toHaveBeenCalledWith(null, true)
  })

  it.each([
    ["a login adopted from the Codex CLI", codex({ isExternal: true })],
    ["an API key", codex({ authMode: "api_key" })],
  ])("is not offered for %s", (_name, account) => {
    open(account)
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
  })

  it.each([
    ["remote_sign_out_failed: revoke_token 503", "signOutRemotelyFailed"],
    ["keyring is locked", "keyring is locked"],
  ])("shows %s and stays open", async (message, shown) => {
    const user = userEvent.setup()
    open(
      codex(),
      jest.fn(async () => {
        throw new Error(message)
      })
    )
    await waitFor(() => expect(screen.getByText("removeConfirm")).toBeEnabled())
    await user.click(screen.getByText("removeConfirm"))
    expect(await screen.findByRole("alert")).toHaveTextContent(shown)
    expect(screen.getByText("removeConfirm")).toBeEnabled()
  })
})
