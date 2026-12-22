/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))

import { CollabError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getNativeSelect } from "@/lib/testing/select-option"
import { MyAccessRequests } from "./my-access-requests"

const request = (over: object = {}) => ({
  id: "war_1",
  workspaceId: "w1",
  requestedRole: "viewer",
  status: "pending",
  decisionReason: null,
  grantedRole: null,
  grantedExpiresAt: null,
  createdAt: 1,
  ...over,
})
const resolver = (client: Record<string, jest.Mock>, orgId = "org_a") => {
  const context = {
    localAccountId: "a",
    orgId,
    userId: "usr_a",
    client: { baseUrl: "b", ...client },
  } as unknown as CurrentCollabContext
  return async () => context
}

beforeEach(() => jest.clearAllMocks())

it("asks for a seat, then shows it waiting and lets it be withdrawn", async () => {
  let rows: object[] = []
  const client = {
    listAccessRequests: jest.fn(async () => rows),
    requestWorkspaceAccess: jest.fn(async () => {
      rows = [request()]
    }),
    withdrawAccessRequest: jest.fn(async () => {
      rows = [request({ status: "withdrawn", decisionReason: "x" })]
    }),
  }
  const resolveContext = resolver(client)
  render(<MyAccessRequests orgId="org_a" workspaceId="w1" resolveContext={resolveContext} />)
  fireEvent.change(getNativeSelect(await screen.findByLabelText("roleLabel")), {
    target: { value: "member" },
  })
  fireEvent.change(screen.getByLabelText("noteLabel"), { target: { value: " launch " } })
  fireEvent.click(screen.getByRole("button", { name: "send" }))
  await waitFor(() =>
    expect(client.requestWorkspaceAccess).toHaveBeenCalledWith("org_a", "w1", {
      role: "member",
      note: "launch",
    })
  )
  expect(await screen.findByText("status.pending")).toBeVisible()
  // One question at a time.
  expect(screen.queryByRole("button", { name: "send" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "withdraw" }))
  expect(await screen.findByText("status.withdrawn")).toBeVisible()
  expect(client.withdrawAccessRequest).toHaveBeenCalledWith("org_a", "war_1")
  expect(screen.getByRole("button", { name: "send" })).toBeVisible()
})

it("shows why a request was refused and lets the person ask again", async () => {
  const client = {
    listAccessRequests: jest.fn(async () => [
      request({ status: "denied", decisionReason: "ask Mia" }),
      request({ id: "war_0" }),
    ]),
    requestWorkspaceAccess: jest.fn(async () => {
      throw new CollabError(409, "access_already_held", "access_already_held")
    }),
  }
  const resolveContext = resolver(client)
  render(<MyAccessRequests orgId="org_a" workspaceId="w1" resolveContext={resolveContext} />)
  expect(await screen.findByText("decisionReason(ask Mia)")).toBeVisible()
  expect(screen.queryByTestId("my-access-request-war_0")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "send" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("toast.failed", {
      description: "errors.accessAlreadyHeld",
    })
  )
})

it("lists every request without a workspace, and offers no form there", async () => {
  const client = {
    listAccessRequests: jest.fn(async () => [
      request({ status: "approved", grantedRole: "viewer", grantedExpiresAt: 9 }),
      request({ id: "war_2", workspaceId: "w2", status: "approved", grantedRole: "member" }),
    ]),
  }
  const resolveContext = resolver(client)
  render(<MyAccessRequests orgId="org_a" workspaceId={null} resolveContext={resolveContext} />)
  expect(await screen.findByTestId("my-access-request-war_1")).toHaveTextContent(
    "grantedUntil(viewer,date(9))"
  )
  expect(screen.getByTestId("my-access-request-war_2")).toHaveTextContent("w2")
  expect(screen.queryByRole("button", { name: "send" })).toBeNull()
})

it("asks nothing of another organization's server", async () => {
  const listAccessRequests = jest.fn(async () => [])
  const resolveContext = jest.fn(resolver({ listAccessRequests }, "org_b"))
  render(<MyAccessRequests orgId="org_a" workspaceId="w1" resolveContext={resolveContext} />)
  await waitFor(() => expect(resolveContext).toHaveBeenCalled())
  expect(listAccessRequests).not.toHaveBeenCalled()
})
