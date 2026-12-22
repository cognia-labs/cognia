/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import en from "@/i18n/messages/en/pet.json"
import { NO_PET_ACTIVITY, type PetActivity } from "@/lib/pet/activity/tray"
import { PetCardActivity } from "./pet-card-activity"

const activity: PetActivity = {
  rows: [
    {
      id: "chat:c1",
      section: "needs-you",
      kind: "conversation",
      title: "Trip",
      state: "approval",
      at: 1,
    },
    { id: "run:r1", section: "unread", kind: "run", title: "Report", state: "failed", at: 2 },
    {
      id: "scheduled:e1",
      section: "unread",
      kind: "scheduled",
      title: "",
      state: "finished",
      at: 3,
    },
    { id: "run:r2", section: "working", kind: "run", title: "Build", state: "working", at: 4 },
  ],
  counts: { "needs-you": 1, unread: 5, working: 1 },
}
const request = jest.fn(async (_kind: string, _body: unknown) => ({}) as never)
const onError = jest.fn()

const messages = "pet" in en ? en : { pet: en }
const view = (value: PetActivity) =>
  render(
    <NextIntlClientProvider locale="en" messages={messages as never} timeZone="UTC">
      <PetCardActivity activity={value} request={request} onError={onError} />
    </NextIntlClientProvider>
  )

beforeEach(() => jest.clearAllMocks())

it("counts what waits for the person, and names every count", () => {
  view(activity)
  expect(screen.getByTestId("pet-card-activity-badge")).toHaveTextContent("6")
  expect(
    screen.getByRole("button", { name: "Activity: 1 need you, 5 unread, 1 working" })
  ).toBeInTheDocument()
})

it("only hints at work that runs", () => {
  view({ rows: [activity.rows[3]], counts: { "needs-you": 0, unread: 0, working: 1 } })
  expect(screen.queryByTestId("pet-card-activity-badge")).toBeNull()
  expect(screen.getByTestId("pet-card-activity-working")).toBeInTheDocument()
})

it("lists the sections in order and opens a row in the main window", () => {
  view(activity)
  fireEvent.click(screen.getByTestId("pet-card-activity"))
  const rows = screen.getAllByTestId("pet-card-activity-row")
  expect(rows.map((row) => row.dataset.section)).toEqual([
    "needs-you",
    "unread",
    "unread",
    "working",
  ])
  expect(rows[0]).toHaveTextContent("Conversation · Waiting for your approval")
  expect(rows[2]).toHaveTextContent("Untitled")
  expect(screen.getByTestId("pet-card-activity-unread")).toHaveTextContent("3 more")
  fireEvent.click(rows[1])
  expect(request).toHaveBeenCalledWith("openActivity", { rowId: "run:r1" })
  expect(screen.queryByTestId("pet-card-activity-tray")).toBeNull()
})

it("marks one or every listed unread row as seen", () => {
  view(activity)
  fireEvent.click(screen.getByTestId("pet-card-activity"))
  const unread = within(screen.getByTestId("pet-card-activity-unread"))
  fireEvent.click(unread.getAllByTestId("pet-card-activity-clear")[1])
  expect(request).toHaveBeenLastCalledWith("clearActivity", { rowIds: ["scheduled:e1"] })
  fireEvent.click(unread.getByTestId("pet-card-activity-clear-all"))
  expect(request).toHaveBeenLastCalledWith("clearActivity", { rowIds: ["run:r1", "scheduled:e1"] })
  expect(screen.getAllByTestId("pet-card-activity-clear")).toHaveLength(2)
})

it("says when nothing is going on, and reports a refused request", async () => {
  const { unmount } = view(NO_PET_ACTIVITY)
  fireEvent.click(screen.getByRole("button", { name: "Activity" }))
  expect(screen.getByText(/Nothing needs you/)).toBeInTheDocument()
  unmount()
  const refused = new Error("not-found")
  request.mockRejectedValueOnce(refused)
  view(activity)
  fireEvent.click(screen.getByTestId("pet-card-activity"))
  fireEvent.click(screen.getAllByTestId("pet-card-activity-row")[0])
  await waitFor(() => expect(onError).toHaveBeenCalledWith(refused))
})
