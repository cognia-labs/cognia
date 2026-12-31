/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { AssistantReadiness, AssistantReadinessSheet } from "./assistant-readiness"

const mockLocal = { getUpcomingTasks: jest.fn() }
const mockPaired = { getUpcomingTasks: jest.fn() }
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  get schedulerDb() {
    return mockLocal
  },
}))
const mockShowScheduleOf = jest.fn()
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  ...jest.requireActual("@/lib/scheduler/scheduler-host-target"),
  showScheduleOf: (...args: unknown[]) => mockShowScheduleOf(...args),
}))
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  get pairedSchedulerDataSource() {
    return mockPaired
  },
}))
let mockRadar: unknown
jest.mock("@/lib/db/settings", () => ({ getSettings: async () => ({ attentionRadar: mockRadar }) }))
let mockHost: string | undefined
jest.mock("@/hooks/companion/use-paired-host-name", () => ({ usePairedHostName: () => mockHost }))
const mockProbe = jest.fn()
jest.mock("@/lib/integrations/personal-sources/health-probe", () => ({
  probeAllPersonalDataSources: (...args: unknown[]) => mockProbe(...args),
}))
jest.mock("@/lib/radar/source-reads", () => ({
  lastSourceReads: async () => ({
    gmail: { gap: { at: 1, reason: "not-connected", partial: false } },
  }),
}))
let mockAdapters: unknown
jest.mock("@/hooks/inbox/use-inbox-adapters", () => ({ useInboxAdapters: () => mockAdapters }))
let mockHealth: Record<string, unknown> = {}
jest.mock("@/hooks/connectors/use-adapter-health", () => ({
  useAdapterHealth: (id: string) => mockHealth[id],
}))
jest.mock("@/hooks/connectors/use-im-effective-config", () => ({
  useImEffectiveConfig: ({ adapterId }: { adapterId: string }) => ({
    autonomy: { effective: adapterId === "a" ? "suggest" : "act" },
    engagement: { effective: "conversation" },
  }),
}))
let mockTauri = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockTauri }))
jest.mock("@/components/pet/pet-pushes-summary", () => ({
  PetPushesSummary: () => <p>pet summary</p>,
}))
jest.mock("@/components/radar/radar-schedule-status", () => ({
  RadarScheduleStatus: ({ remote }: { remote: boolean }) => (
    <p>schedule of {remote ? "host" : "here"}</p>
  ),
}))
jest.mock("@/components/radar/radar-news-preview", () => ({
  RadarNewsPreview: ({ settings }: { settings: { windowDays: number } }) => (
    <p>preview {settings.windowDays}</p>
  ),
}))
jest.mock("./adapter-health-badge", () => ({
  AdapterHealthBadge: () => <p>needs a new sign-in</p>,
}))

const AT = new Date(2026, 11, 25, 9)
const time = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(AT)
const task = (id: string, type = "goal") => ({ id, type, name: `Task ${id}`, nextRunAt: AT })
const part = (name: string) => screen.getByRole("region", { name })

beforeEach(() => {
  jest.clearAllMocks()
  mockRadar = { enabled: true, windowDays: 7, externalSources: { gmail: true } }
  mockHost = undefined
  mockTauri = true
  mockAdapters = { adapters: [], error: null, retry: jest.fn() }
  mockLocal.getUpcomingTasks.mockResolvedValue([])
})

it("shows what this device does next, without its upkeep", async () => {
  mockLocal.getUpcomingTasks.mockResolvedValue([
    task("m", "conversation-auto-archive"),
    {
      ...task("radar-report::singleton", "radar-report"),
      name: "Attention Radar — periodic report",
    },
    task("1"),
    task("2"),
    task("3"),
  ])
  render(<AssistantReadiness remote={false} />)
  expect(part("Runs on")).toHaveTextContent("This device")
  await waitFor(() => expect(within(part("Next")).getAllByRole("listitem")).toHaveLength(3))
  const rows = within(part("Next")).getAllByRole("listitem")
  expect(rows[0]).toHaveTextContent(`Briefing${time}`)
  expect(rows[2]).toHaveTextContent("Task 2")
  expect(part("Briefing")).toHaveTextContent("schedule of here")
  expect(await screen.findByText("preview 7")).toBeInTheDocument()
  expect(part("Briefing")).toHaveTextContent("in the last 7 days")
  expect(part("What the pet says")).toHaveTextContent("pet summary")
})

it("shows the schedule of the Host that runs it, and nothing this device cannot know", async () => {
  mockHost = "Studio Mac"
  mockPaired.getUpcomingTasks.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([])
  render(<AssistantReadiness remote />)
  expect(part("Runs on")).toHaveTextContent("Studio Mac")
  expect(part("Briefing")).toHaveTextContent("schedule of host")
  expect(await screen.findByText("The schedule could not be read.")).toBeInTheDocument()
  await userEvent.click(within(part("Next")).getByRole("button", { name: "Try again" }))
  expect(await screen.findByText("Nothing is planned.")).toBeInTheDocument()
  expect(mockLocal.getUpcomingTasks).not.toHaveBeenCalled()
  expect(screen.queryByText(/^preview/)).not.toBeInTheDocument()
  expect(screen.queryByRole("region", { name: "Accounts it can read" })).not.toBeInTheDocument()
  expect(screen.queryByRole("region", { name: "What the pet says" })).not.toBeInTheDocument()
})

it("tells what a briefing really read, and checks the connections only when asked", async () => {
  mockProbe.mockResolvedValue(
    Object.fromEntries(
      ["lark", "gmail", "google-calendar", "outlook"].map((id) => [
        id,
        { status: id === "gmail" ? "reauth_required" : "unconfigured" },
      ])
    )
  )
  render(<AssistantReadiness remote={false} />)
  const gmail = await screen.findByTestId("personal-source-last-read-gmail")
  await waitFor(() => expect(gmail).toHaveTextContent("failed: it is not connected"))
  expect(
    within(part("Accounts it can read")).getAllByText("Not part of the briefing.")
  ).toHaveLength(3)
  expect(mockProbe).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "Check the connections" }))
  expect(await screen.findByText("Re-auth needed")).toBeInTheDocument()
  expect(mockProbe).toHaveBeenCalledWith({
    hostAvailable: true,
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  })
})

it("tells which chat accounts are connected and what they do with a message", async () => {
  mockAdapters = {
    adapters: ["a", "b", "c"].map((id) => ({ id, type: "lark", displayName: `Bot ${id}` })),
    error: null,
  }
  mockHealth = {
    a: { current: { state: "running" } },
    b: { current: { state: "unknown" } },
    c: { current: { state: "running" }, reauthRequired: { message: "expired" } },
  }
  render(<AssistantReadiness remote={false} />)
  const [a, b, c] = within(part("Chats it answers")).getAllByRole("listitem")
  expect(a).toHaveTextContent("Connected")
  expect(a).toHaveTextContent("Draft, unless a chat is set differently.")
  expect(b).toHaveTextContent("No recent sign of life")
  expect(b).toHaveTextContent("Assistant, unless")
  expect(c).toHaveTextContent("needs a new sign-in")
  expect(c).not.toHaveTextContent("Connected")
})

it("says when the chat accounts could not be read, and leaves the pet out where there is none", async () => {
  mockTauri = false
  const retry = jest.fn()
  mockAdapters = { adapters: undefined, error: new Error("closed"), retry }
  render(<AssistantReadiness remote={false} />)
  await userEvent.click(within(part("Chats it answers")).getByRole("button", { name: "Try again" }))
  expect(retry).toHaveBeenCalled()
  expect(screen.queryByRole("region", { name: "What the pet says" })).not.toBeInTheDocument()
})

it("reads nothing until it is opened, and links each part to its own settings", async () => {
  render(<AssistantReadinessSheet remote={false} />)
  expect(mockLocal.getUpcomingTasks).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "What runs by itself" }))
  await screen.findByText("Nothing is planned.")
  const link = (name: string) => screen.getByRole("link", { name }).getAttribute("href")
  expect(link("Set up: Briefing")).toBe("/settings?section=radar")
  expect(link("Set up: Accounts it can read")).toContain("connectionsTab=sources")
  expect(link("Set up: Chats it answers")).toContain("connectionsTab=adapters")
  expect(link("Set up: What the pet says")).toContain("section=pet")
})

// D08: from a paired device, "Next" is the Host's schedule, and so is the page it opens.
it.each([
  [false, "local"],
  [true, "paired"],
])("opens the schedule it tells of (of the Host: %s)", async (remote, target) => {
  mockPaired.getUpcomingTasks.mockResolvedValue([])
  render(<AssistantReadiness remote={remote} />)
  await screen.findByText("Nothing is planned.")
  await userEvent.click(within(part("Next")).getByRole("link"))
  expect(mockShowScheduleOf).toHaveBeenLastCalledWith(target)
})
