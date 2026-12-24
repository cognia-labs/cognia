/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(",")})` : key,
  useFormatter: () => ({ dateTime: () => "now", number: (value: number) => String(value) }),
}))

import { CollabError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { ExecutionCapacityPanel } from "./execution-capacity-panel"

const charge = { cpuMillis: 4000, memoryMib: 8192, pids: 100, storageMib: 1000, inodes: 0 }
const held = { cpuMillis: 1500, memoryMib: 1024, pids: 10, storageMib: 2000, inodes: 5, runs: 1 }
const capacity = {
  limits: { org: charge, member: charge, maxRuns: 4, maxMemberRuns: 2 },
  held,
  members: [{ userId: "usr_a", displayName: "Ann", held }],
  nextCursor: null,
}
function setup(getExecutionCapacity: jest.Mock) {
  const context = {
    orgId: "org_a",
    userId: "me",
    client: { baseUrl: "b", getExecutionCapacity },
  } as unknown as CurrentCollabContext
  return render(<ExecutionCapacityPanel context={context} />)
}

it("shows what is reserved against the limits, and says what nobody measures", async () => {
  const read = jest.fn(async () => capacity)
  setup(read)
  const panel = await screen.findByTestId("execution-capacity")
  expect(panel).toHaveTextContent("of(amount.cpuMillis(1.5),amount.cpuMillis(4))")
  expect(panel).toHaveTextContent("of(amount.runs(1),amount.runs(4))")
  expect(panel).toHaveTextContent("scope(now)")
  expect(panel).toHaveTextContent("unmeasured")
  expect(screen.getByRole("progressbar", { name: "dimension.runs" })).toHaveAttribute(
    "aria-valuenow",
    "25"
  )
  // Past its limit reads as full, not beyond.
  expect(screen.getByRole("progressbar", { name: "dimension.storageMib" })).toHaveAttribute(
    "aria-valuenow",
    "100"
  )
  expect(screen.getByTestId("execution-capacity-usr_a")).toHaveTextContent("Ann")
  fireEvent.click(screen.getByRole("button", { name: "refresh" }))
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
})

it("shows no limit where the operator set none, and nothing where nothing runs", async () => {
  setup(jest.fn(async () => ({ ...capacity, limits: null })))
  const panel = await screen.findByTestId("execution-capacity")
  expect(panel).toHaveTextContent("amount.cpuMillis(1.5)")
  expect(screen.queryByRole("progressbar")).toBeNull()

  for (const answer of [
    async () => ({ ...capacity, limits: null, held: { ...held, runs: 0 }, members: [] }),
    async () => {
      throw new CollabError(404, "no")
    },
  ]) {
    const read = jest.fn(answer)
    const { container, unmount } = setup(read)
    await waitFor(() => expect(read).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
    unmount()
  }
})

it("keeps the last reading beside a failed refresh", async () => {
  setup(jest.fn().mockResolvedValueOnce(capacity).mockRejectedValue(new CollabError(500, "down")))
  await screen.findByTestId("execution-capacity-usr_a")
  fireEvent.click(screen.getByRole("button", { name: "refresh" }))
  expect(await screen.findByTestId("execution-capacity-error")).toHaveTextContent(
    "failed(errors.server(down))"
  )
  expect(screen.getByTestId("execution-capacity-usr_a")).toBeInTheDocument()
})

it("reaches the members after the first page (A09)", async () => {
  const read = jest.fn(async (_org: string, { cursor }: { cursor?: string }) =>
    cursor
      ? { ...capacity, members: [{ userId: "usr_z", displayName: "Zoe", held }] }
      : { ...capacity, nextCursor: "p2" }
  )
  setup(read)
  expect(await screen.findByText("membersMore")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "serverList.loadMore" }))
  expect(await screen.findByTestId("execution-capacity-usr_z")).toBeInTheDocument()
  expect(screen.getByTestId("execution-capacity-usr_a")).toBeInTheDocument()
  expect(screen.queryByText("membersMore")).toBeNull()
})
