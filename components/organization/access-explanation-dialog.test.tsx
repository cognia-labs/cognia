/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) =>
    `${namespace}.${key}${values ? `(${Object.values(values).join(",")})` : ""}`,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { CollabError, type CollabAccessExplanation } from "@/lib/collab/client"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import en from "@/i18n/messages/en.json"
import { getNativeSelect } from "@/lib/testing/select-option"
import { AccessExplanationDialog } from "./access-explanation-dialog"

const contextWith = (explainAccess: jest.Mock) =>
  ({
    orgId: "org_a",
    client: {
      listWorkspaces: async () => [
        { id: "w1", name: "Mercury" },
        { id: "w2", name: "Mars" },
      ],
      explainAccess,
    },
  }) as unknown as CurrentCollabContext

const explanation = (over: Partial<CollabAccessExplanation> = {}): CollabAccessExplanation => ({
  userId: "usr_a",
  workspaceId: "w1",
  workspaceState: "archived",
  orgRole: "admin",
  pausedAt: null,
  seat: { role: "viewer", expiresAt: 9, active: false },
  sources: [{ via: "org-admin", role: "maintainer" }],
  actions: [
    { action: "workspace.read", allowed: true, reason: null },
    { action: "workspace.write", allowed: false, reason: "workspace_archived" },
    { action: "future.thing", allowed: false, reason: "role_insufficient" },
  ],
  withoutSeat: { actions: ["workspace.read"] },
  ...over,
})

const open = async (explainAccess: jest.Mock, workspace = "w1") => {
  const context = contextWith(explainAccess)
  render(
    <AccessExplanationDialog
      context={context}
      person={{ userId: "usr_a", name: "Ada" }}
      onClose={jest.fn()}
    />
  )
  fireEvent.change(getNativeSelect(await screen.findByRole("combobox")), {
    target: { value: workspace },
  })
}

it("says what opens the workspace, what each action is refused for and what the seat adds", async () => {
  const explainAccess = jest.fn(async () => explanation())
  await open(explainAccess)
  const write = await screen.findByTestId("access-explanation-workspace.write")
  expect(explainAccess).toHaveBeenCalledWith("org_a", {
    userId: "usr_a",
    workspaceId: "w1",
    signal: expect.any(AbortSignal),
  })
  expect(write).toHaveTextContent("collabCapabilities.action.workspace.write")
  expect(write).toHaveTextContent("organization.access.reason.workspace_archived")
  expect(write).toHaveAttribute("data-allowed", "false")
  expect(screen.getByTestId("access-explanation-workspace.read")).toHaveTextContent("allowed")
  // An action this build does not know keeps the server's spelling.
  expect(screen.getByTestId("access-explanation-future.thing")).toHaveTextContent("future.thing")
  const dialog = screen.getByTestId("access-explanation")
  expect(dialog).toHaveTextContent("seatEnded(date(9))")
  expect(dialog).toHaveTextContent("workspaceState.archived")
  expect(dialog).toHaveTextContent("source.org-admin(workspace.members.role.maintainer)")
  expect(screen.getByTestId("access-explanation-without-seat")).toHaveTextContent(
    "collabCapabilities.action.workspace.read"
  )
})

it("says when nothing opens it, and shows the server's refusal", async () => {
  const explainAccess = jest
    .fn()
    .mockResolvedValueOnce(
      explanation({ orgRole: null, seat: null, sources: [], pausedAt: 4, actions: [] })
    )
    .mockRejectedValueOnce(new CollabError(404, "not found"))
  await open(explainAccess)
  expect(await screen.findByText("organization.access.opensNot")).toBeVisible()
  expect(screen.getByText("organization.access.paused(date(4))")).toBeVisible()
  expect(screen.queryByTestId("access-explanation-without-seat")).toBeNull()
  fireEvent.change(getNativeSelect(screen.getByRole("combobox")), { target: { value: "w2" } })
  expect(await screen.findByRole("alert")).toHaveTextContent("errors.notFound")
})

it("has words for every reason the server gives", () => {
  expect(Object.keys(en.organization.access.reason).sort()).toEqual([
    "member_paused",
    "no_standing",
    "role_insufficient",
    "seat_expired",
    "workspace_archived",
    "workspace_retired",
  ])
})

it("answers again when a seat changes, when it runs out and on demand, and says when (A12)", async () => {
  const seat = { role: "member" as const, expiresAt: Date.now() + 60_000, active: true }
  const explainAccess = jest
    .fn()
    .mockResolvedValueOnce(explanation({ seat, workspaceState: "active" }))
    .mockResolvedValueOnce(explanation({ seat: { ...seat, role: "viewer" } }))
    .mockResolvedValueOnce(explanation({ seat: { ...seat, active: false } }))
    .mockRejectedValue(new CollabError(500, "down"))
  await open(explainAccess)
  const dialog = screen.getByTestId("access-explanation")
  await waitFor(() => expect(dialog).toHaveTextContent("seat(workspace.members.role.member)"))
  expect(screen.getByTestId("access-explanation-read-at")).toHaveTextContent("readAt(date(")

  jest.useFakeTimers()
  try {
    await act(async () => {
      publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity: "membership" })
      await jest.advanceTimersByTimeAsync(400)
    })
    expect(dialog).toHaveTextContent("seat(workspace.members.role.viewer)")
    // Nothing announces a seat running out.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(70_000)
    })
    expect(dialog).toHaveTextContent("seatEnded")
    expect(explainAccess).toHaveBeenCalledTimes(3)
  } finally {
    jest.useRealTimers()
  }
  fireEvent.click(screen.getByRole("button", { name: "organization.access.refresh" }))
  // A failed re-read leaves the last answer, and says so.
  expect(await screen.findByTestId("server-list-stale")).toBeInTheDocument()
  expect(dialog).toHaveTextContent("seatEnded")
})
