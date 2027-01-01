/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ChatSession } from "@cognia/agent-config-types"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

const branchesRef: { current: number } = { current: 0 }
const listSessionBranches = jest.fn(async (_id: string) =>
  Array.from({ length: branchesRef.current })
)
jest.mock("@/lib/db/sessions", () => ({
  listSessionBranches: (id: string) => listSessionBranches(id),
}))
jest.mock("@/hooks/data", () => {
  const react = jest.requireActual<typeof import("react")>("react")
  return {
    // Resolves the async query the way the live query would, one tick later.
    useClientLiveQuery: <T,>(query: () => Promise<T>, deps: unknown[], initial: T): T => {
      const [value, setValue] = react.useState<T>(initial)
      react.useEffect(() => {
        let alive = true
        void query().then((next) => {
          if (alive) setValue(next)
        })
        return () => {
          alive = false
        }
      }, deps)
      return value
    },
  }
})

const revokeLinks = jest.fn()
jest.mock("@/components/share/revoke-share-links-option", () => ({
  // The option's own count and toasts are pinned in its suite; here it is a
  // plain checkbox that records which conversations it was asked about.
  RevokeShareLinksOption: (props: {
    sessionIds: readonly string[]
    selected: readonly string[]
    onSelectedChange: (linkIds: string[]) => void
  }) => (
    <input
      type="checkbox"
      aria-label="revoke share links"
      data-session-ids={props.sessionIds.join(",")}
      checked={props.selected.length > 0}
      onChange={(event) => props.onSelectedChange(event.target.checked ? ["link-1"] : [])}
    />
  ),
  useRevokeShareLinksAfterDelete: () => (ids: readonly string[]) => revokeLinks(ids),
}))

const installedApps: { current: { installId: string; displayName: string }[] } = { current: [] }
const uninstallApps = jest.fn(async (_installs: unknown[]) => undefined)
const appQueries: unknown[] = []
jest.mock("@/components/artifacts/installed-apps-deletion", () => ({
  // The notice's own rendering and port use are pinned in its suite.
  InstalledAppsDeletionNotice: ({ installs }: { installs: { displayName: string }[] }) =>
    installs.length ? <p>{`uninstalls ${installs.map((i) => i.displayName).join(", ")}`}</p> : null,
  useInstalledAppsAffected: (query: unknown) => {
    appQueries.push(query)
    return query ? installedApps.current : []
  },
  useUninstallAppsBeforeDeletion: () => uninstallApps,
}))

import { ConversationDeleteConfirm } from "./conversation-delete-confirm"

const session: ChatSession = {
  id: "s1",
  title: "Daily standup",
  createdAt: 1,
  updatedAt: 1,
  kind: "direct",
}

beforeEach(() => {
  branchesRef.current = 0
  listSessionBranches.mockClear()
  revokeLinks.mockClear()
  installedApps.current = []
  uninstallApps.mockClear()
  appQueries.length = 0
})

describe("<ConversationDeleteConfirm />", () => {
  it("asks before deleting, naming the conversation", async () => {
    render(
      <ConversationDeleteConfirm session={session} onCancel={jest.fn()} onConfirm={jest.fn()} />
    )
    const dialog = await screen.findByTestId("conversation-delete-confirm")
    expect(dialog).toHaveTextContent('deleteConfirmTitle:{"title":"Daily standup"}')
    expect(dialog).toHaveTextContent("deleteConfirmBody")
  })

  it("mentions the branches that will be kept", async () => {
    branchesRef.current = 2
    render(
      <ConversationDeleteConfirm session={session} onCancel={jest.fn()} onConfirm={jest.fn()} />
    )
    expect(await screen.findByText(/deleteConfirmBranches:\{"count":2\}/)).toBeInTheDocument()
    expect(listSessionBranches).toHaveBeenCalledWith("s1")
  })

  it("does not query branches while closed", () => {
    render(<ConversationDeleteConfirm session={null} onCancel={jest.fn()} onConfirm={jest.fn()} />)
    expect(screen.queryByTestId("conversation-delete-confirm")).toBeNull()
    expect(listSessionBranches).not.toHaveBeenCalled()
  })

  it("deletes only on the explicit confirm", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    render(
      <ConversationDeleteConfirm session={session} onCancel={jest.fn()} onConfirm={onConfirm} />
    )
    await user.click(await screen.findByTestId("conversation-delete-confirm-action"))
    expect(onConfirm).toHaveBeenCalledWith(session)
  })

  it("names the Artifact Apps the delete uninstalls, and uninstalls them first (ADR-0261)", async () => {
    const user = userEvent.setup()
    installedApps.current = [{ installId: "i1", displayName: "Todo app" }]
    let release!: () => void
    uninstallApps.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(undefined)))
    )
    const onConfirm = jest.fn()
    render(
      <ConversationDeleteConfirm session={session} onCancel={jest.fn()} onConfirm={onConfirm} />
    )
    expect(appQueries).toContainEqual({ sessionIds: ["s1"] })
    expect(await screen.findByText("uninstalls Todo app")).toBeInTheDocument()
    await user.click(screen.getByTestId("conversation-delete-confirm-action"))
    expect(uninstallApps).toHaveBeenCalledWith(installedApps.current)
    expect(onConfirm).not.toHaveBeenCalled()
    release()
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(session))
  })

  it("backs out on cancel", async () => {
    const user = userEvent.setup()
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    render(
      <ConversationDeleteConfirm session={session} onCancel={onCancel} onConfirm={onConfirm} />
    )
    await user.click(await screen.findByRole("button", { name: "cancel" }))
    expect(onCancel).toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("names an untitled conversation instead of quoting nothing", async () => {
    render(
      <ConversationDeleteConfirm
        session={{ ...session, title: "" }}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(await screen.findByTestId("conversation-delete-confirm")).toHaveTextContent(
      'deleteConfirmTitle:{"title":"untitled"}'
    )
  })

  it("names a placeholder-titled conversation in the reader's words", async () => {
    render(
      <ConversationDeleteConfirm
        session={{ ...session, title: "New chat" }}
        onCancel={jest.fn()}
        onConfirm={jest.fn()}
      />
    )
    expect(await screen.findByTestId("conversation-delete-confirm")).toHaveTextContent(
      'deleteConfirmTitle:{"title":"placeholderTitle"}'
    )
  })

  it("offers to revoke the conversation's share links, and revokes them only when asked", async () => {
    const user = userEvent.setup()
    const onConfirm = jest.fn()
    const { rerender } = render(
      <ConversationDeleteConfirm session={session} onCancel={jest.fn()} onConfirm={onConfirm} />
    )
    const option = await screen.findByRole("checkbox", { name: "revoke share links" })
    expect(option).toHaveAttribute("data-session-ids", "s1")
    await user.click(option)
    await user.click(screen.getByTestId("conversation-delete-confirm-action"))
    expect(revokeLinks).toHaveBeenCalledWith(["link-1"])
    expect(onConfirm).toHaveBeenCalledWith(session)

    // The next conversation's confirm starts unchecked.
    revokeLinks.mockClear()
    const other = { ...session, id: "s2", title: "Retro" }
    rerender(
      <ConversationDeleteConfirm session={other} onCancel={jest.fn()} onConfirm={onConfirm} />
    )
    expect(await screen.findByRole("checkbox", { name: "revoke share links" })).not.toBeChecked()
    await user.click(screen.getByTestId("conversation-delete-confirm-action"))
    expect(revokeLinks).not.toHaveBeenCalled()
  })

  it("forgets the choice when the reader backs out", async () => {
    const user = userEvent.setup()
    const onCancel = jest.fn()
    const { rerender } = render(
      <ConversationDeleteConfirm session={session} onCancel={onCancel} onConfirm={jest.fn()} />
    )
    await user.click(await screen.findByRole("checkbox", { name: "revoke share links" }))
    await user.click(screen.getByRole("button", { name: "cancel" }))
    expect(onCancel).toHaveBeenCalled()
    rerender(<ConversationDeleteConfirm session={null} onCancel={onCancel} onConfirm={jest.fn()} />)
    rerender(
      <ConversationDeleteConfirm session={session} onCancel={onCancel} onConfirm={jest.fn()} />
    )
    expect(await screen.findByRole("checkbox", { name: "revoke share links" })).not.toBeChecked()
    expect(revokeLinks).not.toHaveBeenCalled()
  })

  it("does not invoke onCancel when confirming deletion", async () => {
    const user = userEvent.setup()
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    render(
      <ConversationDeleteConfirm session={session} onCancel={onCancel} onConfirm={onConfirm} />
    )
    await user.click(screen.getByTestId("conversation-delete-confirm-action"))
    expect(onConfirm).toHaveBeenCalledWith(session)
    expect(onCancel).not.toHaveBeenCalled()
  })
})
