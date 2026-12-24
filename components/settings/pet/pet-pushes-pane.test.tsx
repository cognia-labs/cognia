import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  DEFAULT_PET_PUSH,
  type PetPushSettings,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

let topics: { id: string; topic: string; lastResearchedAt: number | null }[] | undefined = []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => topics }))
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn() }))
let push: PetPushSettings | undefined
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (settings: unknown) => unknown) => select({ petSettings: { push } }),
}))
const saved: PetPushSettings[] = []
jest.mock("@/lib/pet/settings-sync", () => ({
  updatePetSettings: async (change: (latest: PetSettings) => PetSettings) => {
    saved.push(change({ push } as PetSettings).push!)
  },
}))
const addWatchTopic = jest.fn(async (_topic: string) => "added")
const removeWatchTopic = jest.fn(async (_id: string) => {})
jest.mock("@/lib/pet/push/watch-list", () => ({
  TOPIC_MAX_CHARS: 120,
  WATCH_LIST_LIMIT: 20,
  RESEARCH_PER_DAY: 5,
  addWatchTopic: (topic: string) => addWatchTopic(topic),
  removeWatchTopic: (id: string) => removeWatchTopic(id),
}))
const toast = { warning: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  get toast() {
    return toast
  },
}))

import { PetPushesPane } from "./pet-pushes-pane"

beforeEach(() => {
  push = undefined
  topics = []
  saved.length = 0
  jest.clearAllMocks()
})

describe("PetPushesPane", () => {
  it("switches one source and leaves the rest", async () => {
    render(<PetPushesPane />)
    fireEvent.click(screen.getByRole("switch", { name: "Greetings" }))
    await waitFor(() => expect(saved).toEqual([{ ...DEFAULT_PET_PUSH, greeting: false }]))
  })

  it("moves the quiet hours, ignoring a half-typed time", async () => {
    render(<PetPushesPane />)
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "21:30" } })
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "" } })
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0]!.quietHours).toEqual({ enabled: true, start: "21:30", end: "08:00" })
    push = { ...DEFAULT_PET_PUSH, quietHours: { ...DEFAULT_PET_PUSH.quietHours, enabled: false } }
    render(<PetPushesPane />)
    expect(screen.getAllByLabelText("From").at(-1)).toBeDisabled()
  })

  it("adds a topic, and says why it could not", async () => {
    render(<PetPushesPane />)
    expect(screen.getByText(/Nothing yet/)).toBeInTheDocument()
    const input = screen.getByRole("textbox", { name: "Add topic" })
    const add = async (topic: string) => {
      fireEvent.change(input, { target: { value: topic } })
      fireEvent.click(screen.getByRole("button", { name: "Add topic" }))
      await waitFor(() => expect(addWatchTopic).toHaveBeenLastCalledWith(topic))
    }
    await add("curling")
    await waitFor(() => expect(input).toHaveValue(""))
    addWatchTopic.mockResolvedValueOnce("exists")
    await add("curling again")
    await waitFor(() => expect(toast.warning).toHaveBeenCalled())
    expect(input).toHaveValue("curling again")
  })

  it("removes a topic", () => {
    topics = [{ id: "t1", topic: "curling", lastResearchedAt: null }]
    render(<PetPushesPane />)
    fireEvent.click(screen.getByRole("button", { name: "Stop watching curling" }))
    expect(removeWatchTopic).toHaveBeenCalledWith("t1")
  })

  it("promises no more searches than it makes, and says when each topic was last checked", () => {
    topics = [
      { id: "t1", topic: "curling", lastResearchedAt: null },
      { id: "t2", topic: "chess", lastResearchedAt: new Date(2026, 11, 22, 9, 5).getTime() },
    ]
    render(<PetPushesPane />)
    expect(screen.getByText(/up to 5 of these.*Up to 20 topics/)).toBeInTheDocument()
    expect(screen.getByText("Not checked yet")).toBeInTheDocument()
    expect(screen.getByText(/Last checked 2026-12-22/)).toBeInTheDocument()
  })
})
