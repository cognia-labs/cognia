import { act, fireEvent, render, screen } from "@testing-library/react"

let currentPet: { id: string; name: string } | null
const bindCurrent = jest.fn()
const updateSettings = jest.fn()
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => currentPet }))
jest.mock("@/lib/db/pet-sprite-packs", () => ({
  bindCurrentPetSpritePack: (...args: unknown[]) => bindCurrent(...args),
}))
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) =>
    select({ petSettings: { skinId: "svg" } }),
}))
jest.mock("@/lib/pet/settings-sync", () => ({
  updatePetSettings: (...args: unknown[]) => updateSettings(...args),
}))
const importHatchOutput = jest.fn()
const markHatchImported = jest.fn()
const hatchSessionRecord = jest.fn()
let chatState: {
  sessions: Record<string, { status: string; messages: Array<Record<string, unknown>> }>
}
const listeners = new Set<() => void>()

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) =>
    `${namespace}.${key}${values ? JSON.stringify(values) : ""}`,
}))
jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => true) }))
jest.mock("@/lib/pet/hatch/hatch-sessions", () => ({
  hatchSessionRecord: (...args: unknown[]) => hatchSessionRecord(...args),
  markHatchImported: (...args: unknown[]) => markHatchImported(...args),
}))
jest.mock("@/lib/pet/hatch/import-hatch-output", () => {
  const actual = jest.requireActual("@/lib/pet/hatch/import-hatch-output")
  return { ...actual, importHatchOutput: (...args: unknown[]) => importHatchOutput(...args) }
})
jest.mock("@/stores/chat/chat-store", () => {
  const { useSyncExternalStore } = jest.requireActual("react")
  return {
    useChatStore: (select: (state: unknown) => unknown) =>
      useSyncExternalStore(
        (listener: () => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        () => select(chatState)
      ),
  }
})

import { isTauri } from "@/lib/platform/detect"
import { HatchImportError } from "@/lib/pet/hatch/import-hatch-output"
import PetHatchImportOffer from "./hatch-import-offer"

const REPORT = "Final files: `/pets/fox/pet.json` and `/pets/fox/spritesheet.webp`."
const assistant = (text: string, id = "a1") => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text }],
})

function setChat(status: string, messages: Array<Record<string, unknown>>) {
  chatState = { sessions: { s1: { status, messages } } }
  act(() => {
    for (const listener of [...listeners]) listener()
  })
}

const renderOffer = (sessionId: string | null = "s1") =>
  render(<PetHatchImportOffer formFactor={"inline" as never} context={{ sessionId }} />)

beforeEach(() => {
  currentPet = null
  bindCurrent.mockReset().mockResolvedValue(undefined)
  updateSettings.mockReset().mockResolvedValue(undefined)
  importHatchOutput.mockReset().mockImplementation(async (_output, _labels, { activate }) => ({
    id: "fox",
    displayName: "Fox",
    applied: await activate("fox"),
  }))
  markHatchImported.mockReset()
  hatchSessionRecord.mockReset().mockReturnValue({ sessionId: "s1", startedAt: 1 })
  jest.mocked(isTauri).mockReturnValue(true)
  chatState = { sessions: { s1: { status: "idle", messages: [assistant(REPORT)] } } }
})

describe("PetHatchImportOffer", () => {
  it("offers the reported files once the agent is done, and imports them in one click", async () => {
    renderOffer()
    expect(screen.getByText(/pet\.hatchImport\.detail.*\/pets\/fox/)).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-hatch-import"))
    })
    expect(importHatchOutput).toHaveBeenCalledWith(
      { dir: "/pets/fox", manifestName: "pet.json", atlasName: "spritesheet.webp" },
      {
        fallbackName: "settings.pet.spriteV2.sheetFallbackName",
        description: "settings.pet.spriteV2.sheetDescription",
      },
      { activate: expect.any(Function) }
    )
    expect(updateSettings.mock.calls[0][0]({ motion: "auto" })).toEqual({
      motion: "auto",
      skinId: "sprite-v2",
      activeSpritePackId: "fox",
    })
    expect(bindCurrent).not.toHaveBeenCalled()
    expect(markHatchImported).toHaveBeenCalledWith("s1", {
      dir: "/pets/fox",
      packId: "fox",
      displayName: "Fox",
    })
    expect(screen.getByRole("status")).toHaveTextContent('pet.hatchImport.installed{"name":"Fox"}')
    expect(screen.getByRole("status")).toHaveTextContent("pet.hatchImport.defaultApplied")
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      "/settings?section=pet&petPane=appearance"
    )
    expect(screen.queryByTestId("pet-hatch-import")).not.toBeInTheDocument()
  })

  it("offers both scopes when there is a character and only changes the chosen binding", async () => {
    currentPet = { id: "coder", name: "Ada" }
    renderOffer()
    expect(screen.getByRole("button", { name: "pet.hatchImport.import" })).toBeEnabled()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /character.*Ada/i }))
    })
    expect(bindCurrent).toHaveBeenCalledWith("coder", "fox")
    expect(updateSettings).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent(/characterApplied.*Ada/)
    expect(screen.getByRole("status")).not.toHaveTextContent("defaultApplied")
  })

  it("keeps an installation receipt and points to settings if applying the skin fails", async () => {
    importHatchOutput.mockResolvedValueOnce({ id: "fox", displayName: "Fox", applied: false })
    renderOffer()
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-hatch-import"))
    })
    expect(markHatchImported).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("alert")).toHaveTextContent("pet.hatchImport.applyFailed")
    expect(screen.getByRole("status")).not.toHaveTextContent("defaultApplied")
    expect(screen.getByRole("link")).toHaveTextContent("pet.hatchImport.openAppearance")
  })

  it("waits while the agent is still working", () => {
    chatState = { sessions: { s1: { status: "streaming", messages: [assistant(REPORT)] } } }
    renderOffer()
    expect(screen.queryByTestId("pet-hatch-import-offer")).not.toBeInTheDocument()
    setChat("idle", [assistant(REPORT)])
    expect(screen.getByTestId("pet-hatch-import")).toBeInTheDocument()
  })

  it("shows nothing outside a hatch conversation, off the desktop, or without both files", () => {
    hatchSessionRecord.mockReturnValue(null)
    const { unmount } = renderOffer()
    expect(screen.queryByTestId("pet-hatch-import-offer")).not.toBeInTheDocument()
    unmount()

    hatchSessionRecord.mockReturnValue({ sessionId: "s1", startedAt: 1 })
    jest.mocked(isTauri).mockReturnValue(false)
    const second = renderOffer()
    expect(screen.queryByTestId("pet-hatch-import-offer")).not.toBeInTheDocument()
    second.unmount()

    jest.mocked(isTauri).mockReturnValue(true)
    chatState = {
      sessions: { s1: { status: "idle", messages: [assistant("Only `/pets/fox/pet.json`.")] } },
    }
    const third = renderOffer()
    expect(screen.queryByTestId("pet-hatch-import-offer")).not.toBeInTheDocument()
    third.unmount()

    renderOffer(null)
    expect(screen.queryByTestId("pet-hatch-import-offer")).not.toBeInTheDocument()
  })

  it("says why an import failed and keeps the manual route", async () => {
    importHatchOutput.mockRejectedValueOnce(new HatchImportError({ code: "unreadable" }))
    renderOffer()
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-hatch-import"))
    })
    expect(screen.getByRole("alert")).toHaveTextContent("pet.hatchImport.unreadable")
    expect(screen.getByRole("link")).toHaveTextContent("pet.hatchImport.manual")
    expect(markHatchImported).not.toHaveBeenCalled()

    importHatchOutput.mockRejectedValueOnce(new HatchImportError({ code: "bad-dimensions" }))
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-hatch-import"))
    })
    expect(screen.getByRole("alert")).toHaveTextContent("settings.pet.spriteV2.error.badDimensions")
    importHatchOutput.mockRejectedValueOnce(new HatchImportError({ code: "storage" }))
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-hatch-import"))
    })
    expect(screen.getByRole("alert")).toHaveTextContent("settings.pet.spriteV2.error.storage")
    expect(markHatchImported).not.toHaveBeenCalled()
  })

  it("remembers files it already imported, and offers again for new ones", () => {
    hatchSessionRecord.mockReturnValue({
      sessionId: "s1",
      startedAt: 1,
      imported: { dir: "/pets/fox", packId: "fox", displayName: "Fox" },
    })
    renderOffer()
    expect(screen.getByRole("status")).toHaveTextContent('pet.hatchImport.installed{"name":"Fox"}')

    setChat("idle", [
      assistant(REPORT),
      assistant("Redone: `/pets/fox-2/pet.json`, `/pets/fox-2/spritesheet.webp`.", "a2"),
    ])
    expect(screen.getByTestId("pet-hatch-import")).toBeInTheDocument()
    expect(screen.getByText(/\/pets\/fox-2/)).toBeInTheDocument()
  })
})
