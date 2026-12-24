/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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
  sealedStorageTotal: 2,
  pausedServicesTotal: 1,
  nextCursor: null,
}
const nothing = {
  sealedStorage: [],
  pausedServices: [],
  sealedStorageTotal: 0,
  pausedServicesTotal: 0,
  nextCursor: null,
}
const person = (userId: string, displayName = userId) => ({ userId, displayName })
const people = (...listed: ReturnType<typeof person>[]) => ({ people: listed, nextCursor: null })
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
  // An owner without a seat in the workspace may take it over as well: the
  // server says who, and nothing here second-guesses it (A01).
  const listTeamServiceCandidates = jest.fn(async () =>
    people(person("usr_owner"), person("usr_c"))
  )
  setup({ listDepartures, handOverTeamService, listTeamServiceCandidates })
  expect(await screen.findByText(`kept(date(${30 * DAY}),28)`)).toBeInTheDocument()
  expect(screen.queryByText("Bo")).toBeNull()
  expect(screen.getByTestId("departed-service-bot")).toHaveTextContent(
    "service(kind.im_bot,Work,Ann,50)"
  )
  // Nobody's list is read until somebody is about to be chosen.
  expect(listTeamServiceCandidates).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "assign" }))
  const select = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  await waitFor(() => expect(select).toBeEnabled())
  expect(listTeamServiceCandidates).toHaveBeenCalledWith("org_a", "bot", expect.anything())
  expect([...select.options].map((option) => option.value)).toEqual(["", "usr_owner", "usr_c"])
  fireEvent.change(select, { target: { value: "usr_owner" } })
  expect(screen.getByRole("button", { name: "confirm" })).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox", { name: "reason" }), { target: { value: " left " } })
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(() =>
    expect(handOverTeamService).toHaveBeenCalledWith("org_a", "bot", {
      responsibleUserId: "usr_owner",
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
    listTeamServiceCandidates: jest.fn(async () => people(person("usr_c"))),
    handOverTeamService: jest.fn(async () => {
      throw new CollabError(409, "service_changed", "service_changed")
    }),
  })
  fireEvent.click(await screen.findByRole("button", { name: "assign" }))
  const select = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  await waitFor(() => expect(select).toBeEnabled())
  fireEvent.change(select, { target: { value: "usr_c" } })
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

it("says how much is left, and reaches the rest of the services and of the candidates (A09)", async () => {
  const service = (serviceId: string) => ({ ...left.pausedServices[0]!, serviceId })
  const listDepartures = jest.fn(async (_org: string, { cursor }: { cursor?: string }) =>
    cursor
      ? { ...nothing, pausedServices: [service("last")], pausedServicesTotal: 2 }
      : { ...nothing, pausedServices: [service("bot")], pausedServicesTotal: 2, nextCursor: "p2" }
  )
  const listTeamServiceCandidates = jest.fn(
    async (_org: string, _service: string, { cursor }: { cursor?: string }) =>
      cursor
        ? people(person("usr_2", "Li Wei"))
        : { ...people(person("usr_1", "Li Wei")), nextCursor: "c2" }
  )
  setup({ listDepartures, listTeamServiceCandidates })
  expect(await screen.findByText("servicesMore(1,2)")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "serverList.loadMore" }))
  fireEvent.click(
    within(await screen.findByTestId("departed-service-last")).getByRole("button", {
      name: "assign",
    })
  )
  expect(screen.queryByText("servicesMore(1,2)")).toBeNull()
  fireEvent.click(await screen.findByRole("button", { name: "serverList.loadMore" }))
  const select = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  // Two of one name: the id says which is which.
  await waitFor(() =>
    expect([...select.options].map((option) => option.text)).toEqual([
      "newPerson",
      "Li Wei (usr_1)",
      "Li Wei (usr_2)",
    ])
  )
})

it("keeps what it read beside a failed re-read", async () => {
  const listDepartures = jest
    .fn()
    .mockResolvedValueOnce(left)
    .mockRejectedValue(new CollabError(500, "down"))
  setup({
    listDepartures,
    listTeamServiceCandidates: jest.fn(async () => people(person("usr_c"))),
    handOverTeamService: jest.fn(async () => {
      throw new CollabError(409, "service_changed", "service_changed")
    }),
  })
  fireEvent.click(await screen.findByRole("button", { name: "assign" }))
  const select = getNativeSelect(screen.getByRole("combobox", { name: "newPerson" }))
  await waitFor(() => expect(select).toBeEnabled())
  fireEvent.change(select, { target: { value: "usr_c" } })
  fireEvent.change(screen.getByRole("textbox", { name: "reason" }), { target: { value: "left" } })
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  expect(await screen.findByTestId("departures-error")).toHaveTextContent("serverList.stale")
  expect(screen.getByTestId("departed-service-bot")).toBeInTheDocument()
})
