import { render, screen, fireEvent, act, within } from "@testing-library/react"
import { ShortcutsSection } from "./shortcuts-section"
import { __resetShortcutStoreForTesting, useShortcutStore } from "@/lib/shortcuts/registry"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: { fallback?: string }) =>
    key === "selectionShowToolbar" ? "Show toolbar for current selection" : (vars?.fallback ?? key),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: () => true,
}))

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { invoke } = require("@tauri-apps/api/core") as { invoke: jest.Mock }

beforeEach(() => {
  invoke.mockReset()
  __resetShortcutStoreForTesting()
})

describe("ShortcutsSection", () => {
  it("renders one row per built-in shortcut id", () => {
    render(<ShortcutsSection />)
    expect(screen.getByText("Show / hide window")).toBeInTheDocument()
    expect(screen.getByText("Open log panel")).toBeInTheDocument()
    expect(screen.getByText("Automation kill switch")).toBeInTheDocument()
    expect(screen.getByText("Show toolbar for current selection")).toBeInTheDocument()
    expect(screen.getByText("Capture copied selection")).toBeInTheDocument()
  })

  it("offers a row for every selection-toolbar action chord", () => {
    // Rust's `bind_action_shortcuts` skips any of these the user has re-bound
    // (ADR-0093 §8). Without rows here that branch was unreachable: nothing in
    // the app could produce the override it defends against.
    render(<ShortcutsSection />)
    for (const label of [
      "Selection toolbar: copy",
      "Selection toolbar: explain",
      "Selection toolbar: translate",
      "Selection toolbar: ask",
      "Selection toolbar: add to memory",
      "Selection toolbar: read aloud",
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    // Their defaults have to match the Rust table, or "Reset" hands the user a
    // chord the toolbar never listens on.
    expect(screen.getByText("Alt+Shift+1")).toBeInTheDocument()
    expect(screen.getByText("Alt+Shift+6")).toBeInTheDocument()
  })

  it("Record swaps the row's controls into capture mode", () => {
    render(<ShortcutsSection />)
    const records = screen.getAllByText("Record")
    fireEvent.click(records[0])
    expect(screen.getByText("Press any key…")).toBeInTheDocument()
    expect(screen.getByText("Cancel")).toBeInTheDocument()
  })

  it("Cancel leaves the row's binding untouched", () => {
    render(<ShortcutsSection />)
    fireEvent.click(screen.getAllByText("Record")[0])
    fireEvent.click(screen.getByText("Cancel"))
    expect(screen.queryByText("Press any key…")).toBeNull()
  })

  it("Save invokes shortcut_bind via the store after capturing a chord", async () => {
    invoke.mockResolvedValueOnce(null) // shortcut_check_conflict
    invoke.mockResolvedValueOnce(undefined) // shortcut_bind
    render(<ShortcutsSection />)
    fireEvent.click(screen.getAllByText("Record")[0])
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Space", ctrlKey: true, altKey: true })
      )
      await Promise.resolve()
    })
    fireEvent.click(screen.getByText("Save"))
    await act(async () => {
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledWith(
      "shortcut_bind",
      expect.objectContaining({ id: "tray.show", chord: "ctrl+alt+space" })
    )
  })

  it("Reset row invokes bind with the default chord", async () => {
    invoke.mockResolvedValue(undefined)
    useShortcutStore.setState({
      bindings: { "tray.show": "ctrl+alt+f1" },
      hydrated: true,
    })
    render(<ShortcutsSection />)
    fireEvent.click(screen.getAllByLabelText("Reset to default")[0])
    await act(async () => {
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledWith(
      "shortcut_bind",
      expect.objectContaining({ id: "tray.show", chord: "ctrl+shift+space" })
    )
  })

  describe("optional shortcut rows (no built-in default)", () => {
    it("renders 'Not set' with no Clear button until the user records one", () => {
      render(<ShortcutsSection />)
      expect(screen.getByText("Toggle desktop pet")).toBeInTheDocument()
      // This suite's next-intl mock echoes the key when no fallback is given.
      expect(screen.getByText("petToggleCard")).toBeInTheDocument()
      // The window toggle, the card toggle, 7 desktop pet controls (do not
      // disturb among them), the chat copilot and dictation.
      expect(screen.getAllByText("Not set")).toHaveLength(11)
      expect(screen.getByText("Pet: toggle click-through")).toBeInTheDocument()
      expect(screen.getByText("Pet: toggle do not disturb")).toBeInTheDocument()
      expect(screen.getByText("Pet: reset position")).toBeInTheDocument()
      expect(screen.getByText("Pet: move up")).toBeInTheDocument()
      expect(screen.getByText("Pet: move down")).toBeInTheDocument()
      expect(screen.getByText("Pet: move left")).toBeInTheDocument()
      expect(screen.getByText("Pet: move right")).toBeInTheDocument()
      expect(screen.queryByLabelText("Clear")).toBeNull()
    })

    it("offers no row for the retired nurture commands or the quick menu", () => {
      render(<ShortcutsSection />)
      for (const label of ["Pet: feed", "Pet: play", "Pet: open quick menu", "Pet: toggle focus"]) {
        expect(screen.queryByText(label)).toBeNull()
      }
    })

    it("binds and clears do not disturb like any other optional row", async () => {
      invoke.mockResolvedValue(undefined)
      useShortcutStore.setState({ bindings: { "pet.toggle-dnd": "ctrl+alt+d" }, hydrated: true })
      render(<ShortcutsSection />)
      expect(screen.getAllByText("Not set")).toHaveLength(10)
      fireEvent.click(screen.getByLabelText("Clear"))
      await act(async () => {
        await Promise.resolve()
      })
      expect(invoke).toHaveBeenCalledWith("shortcut_unbind", { id: "pet.toggle-dnd" })
    })

    it("offers the desktop chat copilot's capture as a bindable row", async () => {
      invoke.mockResolvedValue(undefined)
      useShortcutStore.setState({
        bindings: { "chat-copilot.capture": "ctrl+alt+j" },
        hydrated: true,
      })
      render(<ShortcutsSection />)
      // This suite's next-intl mock echoes the key when no fallback is given.
      expect(screen.getByText("chatCopilotCapture")).toBeInTheDocument()
      fireEvent.click(screen.getByLabelText("Clear"))
      await act(async () => {
        await Promise.resolve()
      })
      expect(invoke).toHaveBeenCalledWith("shortcut_unbind", { id: "chat-copilot.capture" })
    })

    it("lets users opt into a global dictation key and clear it", async () => {
      invoke.mockResolvedValue(undefined)
      useShortcutStore.setState({ bindings: { "speech.dictation": "ctrl+alt+d" }, hydrated: true })
      render(<ShortcutsSection />)
      expect(screen.getByText("dictation.toggle")).toBeVisible()
      expect(screen.getByText("Ctrl+Alt+D")).toBeVisible()
      await act(async () => {
        fireEvent.click(screen.getByLabelText("Clear"))
      })
      expect(invoke).toHaveBeenCalledWith("shortcut_unbind", { id: "speech.dictation" })
    })

    it.each([
      { modifiers: { metaKey: true }, chord: "meta+d", label: "⌘D" },
      { modifiers: { ctrlKey: true }, chord: "ctrl+d", label: "⌃D" },
    ])(
      "records and displays $chord for dictation on macOS",
      async ({ modifiers, chord, label }) => {
        const platform = jest.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel")
        try {
          invoke.mockResolvedValue(undefined)
          useShortcutStore.setState({ bindings: {}, hydrated: true })
          render(<ShortcutsSection />)
          const row = within(screen.getByText("dictation.toggle").closest("li")!)
          fireEvent.click(row.getByRole("button", { name: "Record" }))
          fireEvent.keyDown(window, { key: "d", code: "KeyD", ...modifiers })
          expect(await row.findByText(label)).toBeVisible()
          expect(invoke).toHaveBeenCalledWith("shortcut_check_conflict", {
            chord,
            ignoringId: "speech.dictation",
          })
          await act(async () => {
            fireEvent.click(row.getByRole("button", { name: "Save" }))
          })
          expect(invoke).toHaveBeenCalledWith("shortcut_bind", { id: "speech.dictation", chord })
          expect(row.getByText(label)).toBeVisible()
        } finally {
          platform.mockRestore()
        }
      }
    )

    it("ignores a late conflict check for an earlier dictation chord", async () => {
      let resolveFirst!: (owner: string | null) => void
      const first = new Promise<string | null>((resolve) => {
        resolveFirst = resolve
      })
      invoke.mockImplementation(async (command: string, args?: { chord: string }) =>
        command === "shortcut_check_conflict" && args?.chord === "ctrl+d" ? first : null
      )
      useShortcutStore.setState({ bindings: {}, hydrated: true })
      render(<ShortcutsSection />)
      const row = within(screen.getByText("dictation.toggle").closest("li")!)
      fireEvent.click(row.getByRole("button", { name: "Record" }))
      fireEvent.keyDown(window, { key: "k", ctrlKey: true })
      expect(await row.findByText("Ctrl+K")).toBeVisible()
      fireEvent.keyDown(window, { key: "d", ctrlKey: true })
      expect(row.getByRole("button", { name: "Save" })).toBeDisabled()
      fireEvent.keyDown(window, { key: "j", ctrlKey: true })
      expect(await row.findByText("Ctrl+J")).toBeVisible()
      await act(async () => resolveFirst("tray.show"))
      expect(row.getByText("Ctrl+J")).toBeVisible()
      expect(row.getByRole("button", { name: "Save" })).toBeEnabled()
      expect(row.queryByText("Ctrl+D")).toBeNull()
    })

    it("offers a row for capturing a screen region where the picker exists", async () => {
      invoke.mockImplementation(async (command: string) =>
        command === "region_picker_capabilities"
          ? {
              supported: true,
              platform: "macos",
              platformSupported: true,
              screenRecording: "granted",
              accessibility: "granted",
              elementSnap: true,
              rollout: {
                enabled: true,
                elementSnap: true,
                defaults: { enabled: true, elementSnap: true },
                preferences: {},
              },
            }
          : undefined
      )
      render(<ShortcutsSection />)
      expect(await screen.findByText("chatCaptureDesktopRegion")).toBeInTheDocument()
    })

    it("lists no screen-region row where the picker is dormant", async () => {
      invoke.mockImplementation(async (command: string) =>
        command === "region_picker_capabilities"
          ? {
              supported: false,
              platform: "linux",
              screenRecording: "notRequired",
              accessibility: "notRequired",
              elementSnap: false,
            }
          : undefined
      )
      render(<ShortcutsSection />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.queryByText("chatCaptureDesktopRegion")).toBeNull()
    })

    it("shows the bound chord and a Clear button once bound, which unbinds on click", async () => {
      invoke.mockResolvedValue(undefined)
      useShortcutStore.setState({
        bindings: { "pet.toggle-window": "ctrl+alt+p" },
        hydrated: true,
      })
      render(<ShortcutsSection />)
      // Only the card toggle, the 7 desktop pet controls, the chat copilot and
      // dictation still say so.
      expect(screen.getAllByText("Not set")).toHaveLength(10)
      const clearButton = screen.getByLabelText("Clear")
      fireEvent.click(clearButton)
      await act(async () => {
        await Promise.resolve()
      })
      expect(invoke).toHaveBeenCalledWith("shortcut_unbind", { id: "pet.toggle-window" })
    })

    it("binds the pet card toggle apart from the figure toggle", async () => {
      invoke.mockResolvedValue(undefined)
      useShortcutStore.setState({
        bindings: { "pet.toggle-card": "ctrl+alt+k" },
        hydrated: true,
      })
      render(<ShortcutsSection />)
      // The figure toggle still says so; the card toggle carries the chord.
      expect(screen.getAllByText("Not set")).toHaveLength(10)
      fireEvent.click(screen.getByLabelText("Clear"))
      await act(async () => {
        await Promise.resolve()
      })
      expect(invoke).toHaveBeenCalledWith("shortcut_unbind", { id: "pet.toggle-card" })
      expect(invoke).not.toHaveBeenCalledWith("shortcut_unbind", { id: "pet.toggle-window" })
    })
  })
})
