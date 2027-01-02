/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import { CharacterDetailSheet } from "./character-detail-sheet"
import type { Character } from "@cognia/agent-config-types"
import { transport } from "@/lib/tauri"
import { issueHostAdminLease } from "@/lib/tauri/admin-lease"
import { mountWindowedRows } from "@/lib/testing/windowed-rows"
import { useSettingsStore } from "@/stores/settings"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

mountWindowedRows()

const createCharacterMock = jest.fn(async (_d: unknown) => ({ id: "new-id" }))
const updateCharacterMock = jest.fn(async (_id: string, _d: unknown) => undefined)
const deleteCharacterMock = jest.fn(async (_id: string) => undefined)
jest.mock("@/lib/db/characters", () => ({
  createCharacter: (d: unknown) => createCharacterMock(d),
  updateCharacter: (id: string, d: unknown) => updateCharacterMock(id, d),
  deleteCharacter: (id: string) => deleteCharacterMock(id),
}))

const enqueueMock = jest.fn(async (_e: unknown) => undefined)
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueue: (e: unknown) => enqueueMock(e),
}))
jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))
jest.mock("@/lib/tauri/admin-lease", () => ({ issueHostAdminLease: jest.fn() }))

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const callMock = transport.call as jest.Mock
const issueLeaseMock = issueHostAdminLease as jest.Mock

const mkChar = (p: Partial<Character> = {}): Character => ({
  id: "c1",
  name: "Tutor",
  avatarColor: "#abc",
  systemPrompt: "You are a tutor.",
  createdAt: 0,
  updatedAt: 0,
  ...p,
})

beforeEach(() => {
  createCharacterMock.mockClear()
  updateCharacterMock.mockClear()
  deleteCharacterMock.mockClear()
  enqueueMock.mockClear()
  callMock.mockReset()
  callMock.mockResolvedValue(undefined)
  issueLeaseMock.mockReset()
  issueLeaseMock.mockResolvedValue({ token: "lease-1" })
})

describe("CharacterDetailSheet", () => {
  it("dismisses on Android hardware back (popstate)", () => {
    const onOpenChange = jest.fn()
    render(<CharacterDetailSheet open character={null} onOpenChange={onOpenChange} />)
    fireEvent.popState(window)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("shows the create title and disables save until name + prompt are set", () => {
    render(<CharacterDetailSheet open character={null} onOpenChange={() => undefined} />)
    expect(screen.getByText("createTitle")).toBeInTheDocument()
    expect(screen.getByTestId("character-save")).toBeDisabled()

    fireEvent.change(screen.getByTestId("character-name"), { target: { value: "New" } })
    expect(screen.getByTestId("character-save")).toBeDisabled()
    fireEvent.change(screen.getByTestId("character-system-prompt"), {
      target: { value: "Be helpful" },
    })
    expect(screen.getByTestId("character-save")).toBeEnabled()
  })

  it("creates a character and enqueues the mirror write", async () => {
    const onOpenChange = jest.fn()
    render(<CharacterDetailSheet open character={null} onOpenChange={onOpenChange} />)
    fireEvent.change(screen.getByTestId("character-name"), { target: { value: "New" } })
    fireEvent.change(screen.getByTestId("character-system-prompt"), {
      target: { value: "Be helpful" },
    })
    fireEvent.click(screen.getByTestId("character-save"))
    await waitFor(() => expect(createCharacterMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ command: "character_upsert" })
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("edits an existing character via updateCharacter", async () => {
    render(<CharacterDetailSheet open character={mkChar()} onOpenChange={() => undefined} />)
    expect(screen.getByText("editTitle")).toBeInTheDocument()
    fireEvent.change(screen.getByTestId("character-name"), { target: { value: "Tutor v2" } })
    fireEvent.click(screen.getByTestId("character-save"))
    await waitFor(() => expect(updateCharacterMock).toHaveBeenCalledWith("c1", expect.anything()))
  })

  it("paints an oklch avatar colour in the swatch instead of black", () => {
    render(
      <CharacterDetailSheet
        open
        character={mkChar({ avatarColor: "oklch(0.74 0.16 90)" })}
        onOpenChange={() => undefined}
      />
    )
    const swatch = screen.getByTestId("character-avatar-color") as HTMLInputElement
    expect(swatch.value).toMatch(/^#[0-9a-f]{6}$/)
    expect(swatch.value).not.toBe("#000000")
  })

  it("keeps the stored oklch colour when the user saves without picking one", async () => {
    render(
      <CharacterDetailSheet
        open
        character={mkChar({ avatarColor: "oklch(0.74 0.16 90)" })}
        onOpenChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByTestId("character-save"))
    await waitFor(() =>
      expect(updateCharacterMock).toHaveBeenCalledWith(
        "c1",
        expect.objectContaining({ avatarColor: "oklch(0.74 0.16 90)" })
      )
    )
  })

  it("saves the picked model together with the provider it was picked under", async () => {
    useSettingsStore.setState({
      settings: {
        providerSettings: {},
        customProviders: [
          {
            id: "relay",
            name: "Relay",
            baseURL: "https://relay.example/v1",
            apiKey: "k",
            enabled: true,
            models: ["relay-pro"],
          },
        ],
      } as never,
    })
    render(
      <CharacterDetailSheet
        open
        character={mkChar({ providerId: "openai", modelRouting: { execute: "gpt-5" } })}
        onOpenChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /^modelLabel: / }))
    fireEvent.click(await screen.findByRole("option", { name: /relay-pro/ }))
    fireEvent.click(screen.getByTestId("character-save"))
    const pair = expect.objectContaining({ model: "relay-pro", providerId: "relay" })
    await waitFor(() => expect(updateCharacterMock).toHaveBeenCalledWith("c1", pair))
    expect(enqueueMock).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { id: "c1", draft: pair } })
    )
    act(() => useSettingsStore.setState({ settings: undefined as never }))
  })

  it("tells the Host about a model that was set back to the default", async () => {
    render(
      <CharacterDetailSheet
        open
        character={mkChar({ model: "gpt-5", providerId: "openai" })}
        onOpenChange={() => undefined}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /^modelLabel: / }))
    fireEvent.click(await screen.findByRole("option", { name: "modelDefault" }))
    fireEvent.click(screen.getByTestId("character-save"))
    await waitFor(() =>
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: {
            id: "c1",
            draft: expect.objectContaining({ model: null, providerId: null }),
          },
        })
      )
    )
  })

  it("closes the preview only after deleting the character and popping the editor marker", async () => {
    const onOpenChange = jest.fn()
    const onDeleted = jest.fn()
    const editor = (open: boolean) => (
      <CharacterDetailSheet
        open={open}
        character={mkChar()}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />
    )
    const { rerender } = render(editor(true))
    fireEvent.click(screen.getByTestId("character-delete"))
    await waitFor(() => expect(deleteCharacterMock).toHaveBeenCalledWith("c1"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onDeleted).not.toHaveBeenCalled()
    rerender(editor(false))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    fireEvent.popState(window)
    expect(onDeleted).toHaveBeenCalledTimes(1)
    expect(issueLeaseMock).toHaveBeenCalledWith(["character_delete"])
    expect(callMock).toHaveBeenCalledWith("character_delete", {
      id: "c1",
      adminLease: "lease-1",
    })
    expect(enqueueMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ command: "character_delete" })
    )
  })

  it("keeps the local character when the Host rejects deletion", async () => {
    callMock.mockRejectedValueOnce(new Error("approval denied"))
    const onDeleted = jest.fn()
    render(
      <CharacterDetailSheet
        open
        character={mkChar()}
        onOpenChange={() => undefined}
        onDeleted={onDeleted}
      />
    )

    fireEvent.click(screen.getByTestId("character-delete"))

    await waitFor(() => expect(screen.getByTestId("character-delete")).toBeEnabled())
    expect(callMock).toHaveBeenCalled()
    expect(deleteCharacterMock).not.toHaveBeenCalled()
    expect(onDeleted).not.toHaveBeenCalled()
  })

  it("does not dismiss a different preview after a late deletion", async () => {
    const onDeleted = jest.fn()
    const onOpenChange = jest.fn()
    const { unmount } = render(
      <CharacterDetailSheet
        open
        character={mkChar()}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />
    )
    const previousUrl = window.location.href
    try {
      deleteCharacterMock.mockImplementationOnce(async () => {
        window.history.replaceState({}, "", "/discover?category=characters&item=c2")
        return undefined
      })
      fireEvent.click(screen.getByTestId("character-delete"))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
      fireEvent.popState(window)
      expect(onDeleted).not.toHaveBeenCalled()
    } finally {
      unmount()
      window.history.replaceState({}, "", previousUrl)
    }
  })

  it("hides the delete button for built-in characters", () => {
    render(
      <CharacterDetailSheet open character={mkChar({ isBuiltIn: true })} onOpenChange={() => undefined} />
    )
    expect(screen.queryByTestId("character-delete")).not.toBeInTheDocument()
  })
})
