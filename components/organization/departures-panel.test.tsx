/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({
    dateTime: (date: Date) => `date(${date.getTime()})`,
    number: (value: number) => String(value),
  }),
}))

import { CollabError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getNativeSelect } from "@/lib/testing/select-option"
import { DeparturesPanel } from "./departures-panel"

const DAY = 86_400_000
const left = {
  sealedStorage: [
    { userId: "usr_a", displayName: "Ann", sealedAt: 0, keptUntil: 30 * DAY },
    { userId: "usr_b", displayName: "Bo", sealedAt: 0, keptUntil: DAY },
  ],
  pausedServices: [
    {
      serviceId: "bot",
      entryKind: "im_bot",
      workspaceId: "w",
      workspaceName: "Work",
      responsibleUserId: "usr_a",
      responsibleName: "Ann",
      budgetCentsMonthly: 5000,
      state: "paused_owner_departed",
      revision: 3,
    },
  ],
  truncated: false,
}
const nothing = { sealedStorage: [], pausedServices: [], truncated: false }
const member = (userId: string, over: object = {}) => ({
  userId,
  displayName: userId,
  role: "member",
  orgMember: true,
  ...over,
})
function setup(client: Record<string, jest.Mock>) {
  const context = {
    orgId: "org_a",
    userId: "me",
    client: { baseUrl: "b", ...client },
  } as unknown as CurrentCollabContext
  return render(<DeparturesPanel context={context} now={2 * DAY} />)
}

beforeEach(() => jest.clearAllMocks())

it("lists storage still kept, and hands a stopped service to somebody who can run it", async () => {
  const listDepartures = jest.fn().mockResolvedValueOnce(left).mockResolvedValue(nothing)
  const handOverTeamService = jest.fn(async () => undefined)
  const listWorkspaceMembers = jest.fn(async () => [
    member("usr_c"),
    member("usr_v", { role: "viewer" }),
    member("usr_g", { orgMember: false }),
  ])
  setup({ listDepartures, handOverTeamService, listWorkspaceMembers })
  expect(await screen.findByText(`kept(date(${30 * DAY}),28)`)).toBeInTheDocument()
  expect(screen.queryByText("Bo")).toBeNull()
  expect(screen.getByTestId("departed-service-bot")).toHaveTextContent(
    "service(kind.im_bot,Work,Ann,50)"
  )
  // Nobody's list is read until somebody is about to be chosen.
  expect(listWorkspaceMembers).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "assign" }))
  const people = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  await waitFor(() => expect(people).toBeEnabled())
  expect([...people.options].map((option) => option.value)).toEqual(["", "usr_c"])
  fireEvent.change(people, { target: { value: "usr_c" } })
  expect(screen.getByRole("button", { name: "confirm" })).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox", { name: "reason" }), { target: { value: " left " } })
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() =>
    expect(handOverTeamService).toHaveBeenCalledWith("org_a", "bot", {
      responsibleUserId: "usr_c",
      revision: 3,
      reason: "left",
    })
  )
  await waitFor(() => expect(screen.queryByTestId("departures")).toBeNull())
  expect(toast.success).toHaveBeenCalledWith("assigned")
})

it("reads again when somebody else moved the service first", async () => {
  const listDepartures = jest.fn(async () => left)
  setup({
    listDepartures,
    listWorkspaceMembers: jest.fn(async () => [member("usr_c")]),
    handOverTeamService: jest.fn(async () => {
      throw new CollabError(409, "service_changed", "service_changed")
    }),
  })
  fireEvent.click(await screen.findByRole("button", { name: "assign" }))
  const people = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  await waitFor(() => expect(people).toBeEnabled())
  fireEvent.change(people, { target: { value: "usr_c" } })
  fireEvent.change(screen.getByRole("textbox", { name: "reason" }), { target: { value: "left" } })
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("toast.failed", {
      description: "errors.serviceChanged",
    })
  )
  await waitFor(() => expect(listDepartures).toHaveBeenCalledTimes(2))
})

it("says a failed read, and nothing when there is nothing or an older server", async () => {
  setup({
    listDepartures: jest.fn(async () => {
      throw new CollabError(500, "down")
    }),
  })
  expect(await screen.findByTestId("departures-error")).toHaveTextContent(
    "failed(errors.server(down))"
  )
  const old = jest.fn(async () => {
    throw new CollabError(404, "no")
  })
  const { container } = setup({ listDepartures: old })
  await waitFor(() => expect(old).toHaveBeenCalled())
  expect(container).toBeEmptyDOMElement()
})
