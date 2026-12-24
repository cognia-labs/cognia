/** @jest-environment jsdom */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PeerConnections } from "@/hooks/bots/use-peer-connections"
import type { PeerParty } from "@/lib/bot/peer/parties"

import { PeerConnectionsSection } from "./peer-connections-section"

const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))
let mockReach = "local"
jest.mock("@/hooks/bots/use-bot-runtime-reach", () => ({ useBotRuntimeReach: () => mockReach }))
let mockPeers: PeerConnections
jest.mock("@/hooks/bots/use-peer-connections", () => ({ usePeerConnections: () => mockPeers }))
jest.mock("./peer-exchange-list", () => ({ PeerExchangeList: () => null }))

const party = (id: string, patch: Partial<PeerParty> = {}): PeerParty => ({
  key: `squad:${id}`,
  kind: "squad",
  id,
  name: id,
  workspaceId: "w1",
  description: "",
  capabilities: [],
  takesRequests: true,
  ...patch,
})
const connection = (id: string, patch: object = {}, route: object = {}) => ({
  route: {
    id: `r-${id}`,
    fromKey: "squad:Planners",
    toKey: `squad:${id}`,
    workspaceId: "w1",
    accepts: "requests",
    start: "ask",
    createdAt: 1,
    updatedAt: 1,
    ...route,
  } as never,
  otherKey: `squad:${id}` as const,
  other: party(id),
  open: true,
  waitsForOther: false,
  ...patch,
})
const change = jest.fn()
const mount = (over: Partial<PeerConnections> = {}) => {
  mockPeers = {
    loading: false,
    self: party("Planners"),
    connections: { out: [], in: [] },
    candidates: { out: [], in: [] },
    exchanges: [],
    change,
    ...over,
  }
  return render(<PeerConnectionsSection party="squad:Planners" />)
}
const out = () => screen.getByRole("region", { name: "Can contact" })
const incoming = () => screen.getByRole("region", { name: "Can be contacted by" })

beforeEach(() => {
  mockReach = "local"
  change.mockReset().mockResolvedValue(undefined)
  toastError.mockReset()
})

it.each([
  ["paired", /Connections are set on the computer that runs this/],
  ["remote", /Connections are set on the computer that runs this/],
  ["none", /Nothing runs Bots and Squads here/],
])("says where connections live when this shell does not run them (%s)", (reach, text) => {
  mockReach = reach
  mount()
  expect(screen.getByTestId("peer-connections-elsewhere")).toHaveTextContent(text)
  expect(screen.queryByTestId("peer-connections")).not.toBeInTheDocument()
})

it("adds a connection by granting this page's side", async () => {
  const user = userEvent.setup()
  mount({ candidates: { out: [party("Reviewers")], in: [party("Reviewers")] } })
  await user.click(within(out()).getByRole("button", { name: "Add someone it can contact" }))
  await user.click(await screen.findByRole("menuitem", { name: "Reviewers" }))
  expect(change).toHaveBeenCalledWith("out", "squad:Reviewers", { sendAllowed: true })

  await user.click(within(incoming()).getByRole("button", { name: /who can contact it/ }))
  await user.click(await screen.findByRole("menuitem", { name: "Reviewers" }))
  expect(change).toHaveBeenLastCalledWith("in", "squad:Reviewers", { receiveAllowed: true })
})

it("says when there is nobody to connect", () => {
  mount()
  expect(within(out()).getByText(/no other Bot or Squad/)).toBeInTheDocument()
  expect(screen.getByTestId("peer-add-out")).toBeDisabled()
})

it("names the side whose consent is missing and offers it", async () => {
  const user = userEvent.setup()
  mount({
    connections: {
      out: [connection("Reviewers", { open: false, waitsForOther: true })],
      in: [connection("Watchers", { open: false, waitsForOther: false })],
    },
  })
  expect(within(out()).getByText("Waiting for Reviewers to allow it.")).toBeInTheDocument()
  await user.click(within(out()).getByRole("button", { name: "Allow" }))
  expect(change).toHaveBeenCalledWith("out", "squad:Reviewers", { receiveAllowed: true })

  expect(within(incoming()).getByText("Waiting for Planners to allow it.")).toBeInTheDocument()
  await user.click(within(incoming()).getByRole("button", { name: "Allow" }))
  expect(change).toHaveBeenLastCalledWith("in", "squad:Watchers", { receiveAllowed: true })
})

it("changes what a connection allows, and closes both sides at once", async () => {
  const user = userEvent.setup()
  mount({ connections: { out: [connection("Reviewers")], in: [] } })
  const mode = screen.getByRole("combobox", { name: "What is allowed with Reviewers" })
  expect(mode).toHaveTextContent("Requests, ask me each time")
  await user.click(mode)
  await user.click(await screen.findByRole("option", { name: /automatically \(up to 4 an hour\)/ }))
  expect(change).toHaveBeenCalledWith("out", "squad:Reviewers", {
    accepts: "requests",
    start: "automatic",
  })
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled())
  await user.click(screen.getByRole("combobox"))
  await user.click(await screen.findByRole("option", { name: "Notices only" }))
  expect(change).toHaveBeenLastCalledWith("out", "squad:Reviewers", { accepts: "notices" })

  await user.click(screen.getByRole("button", { name: "Disconnect Reviewers" }))
  expect(change).toHaveBeenLastCalledWith("out", "squad:Reviewers", {
    sendAllowed: false,
    receiveAllowed: false,
  })
})

it("says when the receiver cannot run anything now, and lets a deleted one be removed", () => {
  mount({
    connections: {
      out: [
        connection("Sleeping", { other: party("Sleeping", { takesRequests: false }) }),
        connection("Gone", { other: undefined }),
      ],
      in: [connection("Watchers")],
    },
  })
  expect(within(out()).getAllByText("Can only be sent notices right now.")).toHaveLength(1)
  expect(within(incoming()).queryByText(/only be sent notices/)).not.toBeInTheDocument()
  expect(screen.getByRole("combobox", { name: "What is allowed with Deleted" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Disconnect Deleted" })).toBeEnabled()
})

it("says when a change was not saved", async () => {
  change.mockRejectedValueOnce(new Error("disk"))
  const user = userEvent.setup()
  mount({ connections: { out: [connection("Reviewers")], in: [] } })
  await user.click(screen.getByRole("button", { name: "Disconnect Reviewers" }))
  expect(toastError).toHaveBeenCalledWith("The change was not saved.")
})
