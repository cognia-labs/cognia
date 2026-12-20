import { act, render } from "@testing-library/react"
import { __resetTopicsForTesting, readTopic, subscribeTopic } from "@/lib/runtime/topics"

let settings: unknown = { petSettings: { enabled: true, motion: "auto" } }
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) => select(settings),
}))

let dndUntil: number | null = null
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => Promise<unknown>, _deps: unknown[], fallback: unknown) => {
    void query()
    return dndUntil ?? fallback
  },
}))
const getPetState = jest.fn(async () => ({ dndUntil }))
jest.mock("@/lib/db/pet", () => ({ getPetState: () => getPetState() }))

let role = "main"
jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: () => role }))
let tauri = true
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => tauri }))

import { PetStatusPublisher } from "./pet-status-publisher"

beforeEach(() => {
  __resetTopicsForTesting()
  settings = { petSettings: { enabled: true, motion: "auto" } }
  dndUntil = null
  role = "main"
  tauri = true
  getPetState.mockClear()
})

describe("PetStatusPublisher", () => {
  it("publishes that the pet is on with its figure showing by default", () => {
    render(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toEqual({ enabled: true, figureVisible: true, dndUntil: null })
  })

  it("reports a hidden figure and a switched-off pet", () => {
    settings = {
      petSettings: {
        enabled: true,
        motion: "auto",
        desktopPet: { enabled: false, clickThrough: false, size: 256 },
      },
    }
    const { rerender } = render(<PetStatusPublisher />)
    expect(readTopic("pet.status")?.figureVisible).toBe(false)
    settings = { petSettings: { enabled: false, motion: "auto" } }
    rerender(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toEqual({
      enabled: false,
      figureVisible: false,
      dndUntil: null,
    })
  })

  it("never claims a figure in the browser, which has none", () => {
    tauri = false
    role = "web"
    render(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toEqual({ enabled: true, figureVisible: false, dndUntil: null })
  })

  it("carries do not disturb and publishes again the moment it ends", () => {
    jest.useFakeTimers()
    try {
      jest.setSystemTime(1_000)
      dndUntil = 61_000
      const heard = jest.fn()
      const off = subscribeTopic("pet.status", heard)
      render(<PetStatusPublisher />)
      expect(readTopic("pet.status")?.dndUntil).toBe(61_000)
      const before = heard.mock.calls.length
      act(() => {
        jest.advanceTimersByTime(60_000)
      })
      expect(heard.mock.calls.length).toBe(before + 1)
      // The ended stretch is dropped, so readers need no clock of their own.
      expect(readTopic("pet.status")?.dndUntil).toBeNull()
      off()
    } finally {
      jest.useRealTimers()
    }
  })

  it("drops a stretch that ended while the app was closed", () => {
    jest.useFakeTimers()
    try {
      jest.setSystemTime(100_000)
      dndUntil = 61_000
      render(<PetStatusPublisher />)
      act(() => {
        jest.advanceTimersByTime(0)
      })
      expect(readTopic("pet.status")?.dndUntil).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it("publishes nothing before settings load", () => {
    settings = null
    render(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toBeUndefined()
  })

  it("leaves the topic unset in a window without the account database", () => {
    role = "overlay"
    render(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toBeUndefined()
    expect(getPetState).not.toHaveBeenCalled()
  })

  it("withdraws the topic on unmount", () => {
    const { unmount } = render(<PetStatusPublisher />)
    expect(readTopic("pet.status")).toBeDefined()
    unmount()
    expect(readTopic("pet.status")).toBeUndefined()
  })
})
