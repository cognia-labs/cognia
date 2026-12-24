/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: () => "then" }),
  useNow: () => new Date(0),
}))
jest.mock("@/lib/tauri/transport-companion", () => ({
  loadCompanionConfig: () => ({ deviceId: "dev_web", baseUrl: "https://h", hostName: "Web" }),
}))
const hosts = [{ label: "Office", config: { deviceId: "dev_office" } }]
jest.mock("@/stores/remote-host/remote-host-store", () => ({
  useRemoteHostStore: (select: (state: unknown) => unknown) => select({ hosts }),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { CollabError } from "@/lib/collab/client"
import { publishCollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getNativeSelect } from "@/lib/testing/select-option"
import { RunGrants } from "./run-grants"

const RUN = { runId: "11112222-x", workspaceId: "w", hostId: "h1", startedAt: 1 }
const grant = (over: object) => ({
  grantId: "g",
  direction: "incoming",
  runId: RUN.runId,
  workspaceId: "w",
  hostId: "h1",
  counterpartyId: "usr_b",
  counterpartyName: "Bo",
  actions: ["private.content.read"],
  purpose: "review",
  notAfter: 300_000,
  confirmedAt: null,
  deviceId: null,
  ...over,
})
async function setup(client: Record<string, jest.Mock>) {
  const context = { orgId: "org_a", userId: "me", client: { baseUrl: "b", ...client } }
  const resolveContext = async () => context as unknown as CurrentCollabContext
  let view!: ReturnType<typeof render>
  await act(async () => {
    view = render(<RunGrants orgId="org_a" workspaceId="w" resolveContext={resolveContext} />)
  })
  return view
}

beforeEach(() => jest.clearAllMocks())

it("offers one's own run to another member for a while, for a reason", async () => {
  const offerRunGrant = jest.fn(async () => undefined)
  const other = { ...RUN, runId: "other", workspaceId: "elsewhere" }
  await setup({
    listRunGrants: jest.fn(async () => ({ runs: [RUN, other], grants: [] })),
    offerRunGrant,
    listWorkspaceMembers: jest.fn(async () => [
      { userId: "me", displayName: "Me", role: "member", orgMember: true },
      { userId: "usr_b", displayName: "Bo", role: "viewer", orgMember: true },
      { userId: "usr_g", displayName: "Guest", role: "viewer", orgMember: false },
    ]),
  })
  fireEvent.click(await screen.findByRole("button", { name: "offer" }))
  const choices = (name: string) =>
    [...getNativeSelect(screen.getByRole("combobox", { name })).options].map(
      (option) => option.value
    )
  await waitFor(() => expect(choices("recipient")).toEqual(["", "usr_b"]))
  expect(choices("runLabel")).toEqual([RUN.runId])
  const send = screen.getByRole("button", { name: "send" })
  fireEvent.change(getNativeSelect(screen.getByRole("combobox", { name: "recipient" })), {
    target: { value: "usr_b" },
  })
  expect(send).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox", { name: "purpose" }), { target: { value: " why " } })
  fireEvent.change(getNativeSelect(screen.getByRole("combobox", { name: "duration" })), {
    target: { value: "10" },
  })
  fireEvent.click(screen.getByRole("checkbox", { name: "action.read" }))
  expect(send).toBeDisabled()
  fireEvent.click(screen.getByRole("checkbox", { name: "action.stop" }))
  fireEvent.click(send)
  await waitFor(() =>
    expect(offerRunGrant).toHaveBeenCalledWith("org_a", {
      runId: RUN.runId,
      recipientId: "usr_b",
      actions: ["private.run.stop"],
      ttlSeconds: 600,
      purpose: "why",
    })
  )
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("offered"))
})

it("accepts from a chosen device, moves to another, and lets either side end it", async () => {
  const listRunGrants = jest
    .fn()
    .mockResolvedValueOnce({
      runs: [],
      grants: [
        grant({}),
        grant({ grantId: "gone", notAfter: 0 }),
        grant({ grantId: "away", workspaceId: "elsewhere" }),
        grant({ grantId: "mine", direction: "outgoing" }),
      ],
    })
    .mockResolvedValue({ runs: [], grants: [grant({ confirmedAt: 1, deviceId: "dev_office" })] })
  const confirmRunGrant = jest.fn(async () => undefined)
  const endRunGrant = jest.fn(async () => undefined)
  await setup({ listRunGrants, confirmRunGrant, endRunGrant })
  const row = await screen.findByTestId("run-grant-g")
  expect(screen.queryByTestId("run-grant-gone")).toBeNull()
  expect(screen.queryByTestId("run-grant-away")).toBeNull()
  // The owner has no device to choose for the recipient.
  expect(within(screen.getByTestId("run-grant-mine")).queryByRole("combobox")).toBeNull()
  expect(row).toHaveTextContent("left(5)")
  const accept = within(row).getByRole("button", { name: "accept" })
  expect(accept).toBeDisabled()
  const device = getNativeSelect(within(row).getByRole("combobox", { name: "device" }))
  fireEvent.change(device, { target: { value: "dev_office" } })
  fireEvent.click(accept)
  await waitFor(() => expect(confirmRunGrant).toHaveBeenCalledWith("org_a", "g", "dev_office"))
  // Accepted here already; only another device is a change.
  const move = await within(row).findByRole("button", { name: "move" })
  await waitFor(() => expect(move).toBeDisabled())
  fireEvent.change(device, { target: { value: "dev_web" } })
  expect(move).toBeEnabled()
  fireEvent.click(within(row).getByRole("button", { name: "end" }))
  await waitFor(() => expect(endRunGrant).toHaveBeenCalledWith("org_a", "g"))
})

it("explains a refusal and reads again, and stays away from servers without runs", async () => {
  const listRunGrants = jest.fn(async () => ({ runs: [], grants: [grant({})] }))
  await setup({
    listRunGrants,
    endRunGrant: jest.fn(async () => {
      throw new CollabError(409, "x", "run_grant_ended")
    }),
  })
  fireEvent.click(await screen.findByRole("button", { name: "decline" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("toast.failed", {
      description: "errors.runGrantEnded",
    })
  )
  expect(listRunGrants).toHaveBeenCalledTimes(2)
  for (const status of [403, 404]) {
    const { container } = await setup({
      listRunGrants: jest.fn(async () => {
        throw new CollabError(status, "no")
      }),
    })
    expect(container).toBeEmptyDOMElement()
  }
})

it("never offers another run than the one chosen when that one ends (A04)", async () => {
  const other = { ...RUN, runId: "22223333-y" }
  const listRunGrants = jest
    .fn()
    .mockResolvedValueOnce({ runs: [RUN, other], grants: [] })
    .mockResolvedValue({ runs: [other], grants: [] })
  const offerRunGrant = jest.fn(async () => undefined)
  await setup({
    listRunGrants,
    offerRunGrant,
    listWorkspaceMembers: jest.fn(async () => [
      { userId: "usr_b", displayName: "Bo", role: "viewer", orgMember: true },
    ]),
  })
  // Asked about this workspace only.
  expect(listRunGrants).toHaveBeenCalledWith("org_a", expect.objectContaining({ workspaceId: "w" }))
  fireEvent.click(await screen.findByRole("button", { name: "offer" }))
  const run = getNativeSelect(screen.getByRole("combobox", { name: "runLabel" }))
  const recipient = getNativeSelect(screen.getByRole("combobox", { name: "recipient" }))
  await waitFor(() => expect(recipient.options).toHaveLength(2))
  fireEvent.change(recipient, { target: { value: "usr_b" } })
  const purpose = screen.getByRole("textbox", { name: "purpose" })
  fireEvent.change(purpose, { target: { value: "look at the first run" } })
  const send = screen.getByRole("button", { name: "send" })
  expect(send).toBeEnabled()

  act(() =>
    publishCollabAccessSignal(getActiveAccountId(), { reason: "changed", entity: "run_grant" })
  )
  expect(await screen.findByText("runEnded")).toBeInTheDocument()
  expect(run).toHaveValue("")
  expect(send).toBeDisabled()
  fireEvent.submit(send.closest("form")!)
  expect(offerRunGrant).not.toHaveBeenCalled()

  // Choosing the other run is a new offer: the reason was about the first.
  fireEvent.change(run, { target: { value: other.runId } })
  expect(screen.queryByText("runEnded")).toBeNull()
  expect(purpose).toHaveValue("")
  fireEvent.change(purpose, { target: { value: "and this one" } })
  fireEvent.click(send)
  await waitFor(() =>
    expect(offerRunGrant).toHaveBeenCalledWith(
      "org_a",
      expect.objectContaining({ runId: other.runId, purpose: "and this one" })
    )
  )
})
