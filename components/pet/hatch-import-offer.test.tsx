import { act, fireEvent, render, screen } from "@testing-library/react"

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
  importHatchOutput.mockReset()
  markHatchImported.mockReset()
  hatchSessionRecord.mockReset().mockReturnValue({ sessionId: "s1", startedAt: 1 })
  jest.mocked(isTauri).mockReturnValue(true)
  chatState = { sessions: { s1: { status: "idle", messages: [assistant(REPORT)] } } }
})

describe("PetHatchImportOffer", () => {
  it("offers the reported files once the agent is done, and imports them in one click", async () => {
    importHatchOutput.mockResolvedValue({ id: "fox", displayName: "Fox" })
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
      }
    )
    expect(markHatchImported).toHaveBeenCalledWith("s1", {
      dir: "/pets/fox",
      packId: "fox",
      displayName: "Fox",
    })
    expect(screen.getByRole("status")).toHaveTextContent('pet.hatchImport.installed{"name":"Fox"}')
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      "/settings?section=pet&petView=appearance"
    )
    expect(screen.queryByTestId("pet-hatch-import")).not.toBeInTheDocument()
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
