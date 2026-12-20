/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { toast } from "sonner"

import {
  DEFAULT_GLANCE_HOME_SETTINGS,
  homeEntriesFrom,
  homeLayoutFromPreset,
} from "@/lib/glance/home-layout"
import { withEditedHomeEntries, withHomePreset } from "@/lib/glance/layout-edit"
import { DEFAULT_GLANCE_MOBILE_SETTINGS } from "@/lib/glance/mobile-layout"
import { layoutFromPreset } from "@/lib/glance/presets"
import type { GlanceHomeSettings } from "@cognia/plugin-contract/types/glance/layout"

import {
  WelcomeGlanceEditor,
  WelcomeGlanceEditorDialog,
  type WelcomeGlanceEditorProps,
} from "./welcome-glance-editor"

type Glance = WelcomeGlanceEditorProps["glance"]

function makeGlance(overrides: Partial<Glance> = {}): Glance & { save: jest.Mock } {
  return {
    settings: DEFAULT_GLANCE_HOME_SETTINGS,
    save: jest.fn(async () => null),
    pluginCatalog: [],
    trayEntries: layoutFromPreset("usage-first"),
    phoneEntries: null,
    ...overrides,
  } as Glance & { save: jest.Mock }
}

const lastSaved = (glance: { save: jest.Mock }): GlanceHomeSettings =>
  glance.save.mock.calls.at(-1)?.[0]

beforeEach(() => jest.clearAllMocks())

describe("WelcomeGlanceEditor", () => {
  it("applies one of the welcome's own presets", async () => {
    const user = userEvent.setup()
    const glance = makeGlance()
    render(<WelcomeGlanceEditor glance={glance} />)
    await user.click(screen.getByRole("button", { name: "Preset: Balanced" }))
    await user.click(await screen.findByRole("menuitem", { name: "Agent ops" }))
    expect(lastSaved(glance)).toEqual(withHomePreset(DEFAULT_GLANCE_HOME_SETTINGS, "agent-ops"))
    expect(lastSaved(glance).entries).toEqual(homeLayoutFromPreset("agent-ops"))
  })

  it("copies the tray's layout, without quick", async () => {
    const user = userEvent.setup()
    const glance = makeGlance()
    render(<WelcomeGlanceEditor glance={glance} />)
    await user.click(screen.getByRole("button", { name: "Use tray layout" }))
    const saved = lastSaved(glance)
    expect(saved).toEqual(
      withEditedHomeEntries(
        DEFAULT_GLANCE_HOME_SETTINGS,
        homeEntriesFrom(layoutFromPreset("usage-first"))
      )
    )
    expect(saved.entries.some((e) => e.id === "quick")).toBe(false)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Copied the tray panel's layout.")
    )
  })

  it("offers no tray copy where there is no tray", () => {
    render(<WelcomeGlanceEditor glance={makeGlance({ trayEntries: null })} />)
    expect(screen.queryByTestId("welcome-glance-copy-tray")).not.toBeInTheDocument()
  })

  it("explains why the phone copy is off until a phone saved a layout", () => {
    render(<WelcomeGlanceEditor glance={makeGlance()} />)
    const copy = screen.getByRole("button", { name: "Use phone layout" })
    expect(copy).toBeDisabled()
    const hint = screen.getByTestId("welcome-glance-copy-phone-hint")
    expect(hint).toHaveTextContent("Save a layout on your phone to copy it here.")
    expect(copy).toHaveAttribute("aria-describedby", hint.id)
  })

  it("copies the phone's layout once there is one, dropping home pins", async () => {
    const user = userEvent.setup()
    const glance = makeGlance({ phoneEntries: DEFAULT_GLANCE_MOBILE_SETTINGS.entries })
    render(<WelcomeGlanceEditor glance={glance} />)
    expect(screen.queryByTestId("welcome-glance-copy-phone-hint")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Use phone layout" }))
    const saved = lastSaved(glance)
    expect(saved.preset).toBe("custom")
    expect(saved.entries).toEqual(homeEntriesFrom(DEFAULT_GLANCE_MOBILE_SETTINGS.entries))
    expect(saved.entries.every((e) => !("home" in e))).toBe(true)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied your phone's layout."))
  })

  it("edits through the shared layout editor, which never offers quick", async () => {
    const user = userEvent.setup()
    const glance = makeGlance()
    render(<WelcomeGlanceEditor glance={glance} />)
    expect(screen.queryByTestId("glance-editor-row-quick")).not.toBeInTheDocument()
    expect(screen.queryByTestId("glance-editor-hidden-quick")).not.toBeInTheDocument()
    // Activity is offered, hidden by default.
    const activity = screen.getByTestId("glance-editor-hidden-activity")
    await user.click(within(activity).getByRole("button", { name: "Add Activity" }))
    const saved = lastSaved(glance)
    expect(saved.preset).toBe("custom")
    expect(saved.entries.find((e) => e.id === "activity")?.hidden).toBe(false)
  })

  it("says when a change could not be saved, and does not claim a copy", async () => {
    const user = userEvent.setup()
    const glance = makeGlance()
    glance.save.mockResolvedValue("errors.requestFailed")
    render(<WelcomeGlanceEditor glance={glance} />)
    await user.click(screen.getByRole("button", { name: "Use tray layout" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cognia couldn't do that."))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("chains consecutive edits without dropping the first before a re-render", async () => {
    const user = userEvent.setup()
    const glance = makeGlance()
    render(<WelcomeGlanceEditor glance={glance} />)
    await user.click(screen.getByRole("button", { name: "Preset: Balanced" }))
    await user.click(await screen.findByRole("menuitem", { name: "Agent ops" }))
    const activity = screen.getByTestId("glance-editor-hidden-activity")
    await user.click(within(activity).getByRole("button", { name: "Add Activity" }))
    expect(glance.save).toHaveBeenCalledTimes(2)
    expect(glance.save.mock.calls[0][0].preset).toBe("agent-ops")
    const second: GlanceHomeSettings = glance.save.mock.calls[1][0]
    expect(second.preset).toBe("custom")
    // Preserves Agent ops' entries (fleet expanded, start hidden) alongside the newly added Activity.
    expect(second.entries.find((e) => e.id === "fleet")).toMatchObject({
      size: "expanded",
      hidden: false,
    })
    expect(second.entries.find((e) => e.id === "start")?.hidden).toBe(true)
    expect(second.entries.find((e) => e.id === "activity")?.hidden).toBe(false)
  })

  it("does not roll back a newer edit when an earlier save fails out of order", async () => {
    const user = userEvent.setup()
    let failFirst!: (errorKey: string | null) => void
    const save = jest
      .fn<Promise<string | null>, [GlanceHomeSettings]>()
      .mockImplementationOnce(() => new Promise((resolve) => (failFirst = resolve)))
      .mockResolvedValueOnce(null)
    render(<WelcomeGlanceEditor glance={makeGlance({ save })} />)
    await user.click(screen.getByRole("button", { name: "Preset: Balanced" }))
    await user.click(await screen.findByRole("menuitem", { name: "Agent ops" }))
    await user.click(screen.getByRole("button", { name: "Preset: Agent ops" }))
    await user.click(await screen.findByRole("menuitem", { name: "Minimal" }))
    failFirst("errors.requestFailed")
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cognia couldn't do that."))
    expect(screen.getByRole("button", { name: "Preset: Minimal" })).toBeInTheDocument()
  })
})

describe("WelcomeGlanceEditorDialog", () => {
  it("shows the editor with its title and description while open", () => {
    const { rerender } = render(
      <WelcomeGlanceEditorDialog open={false} onOpenChange={jest.fn()} glance={makeGlance()} />
    )
    expect(screen.queryByTestId("welcome-glance-editor")).not.toBeInTheDocument()
    rerender(<WelcomeGlanceEditorDialog open onOpenChange={jest.fn()} glance={makeGlance()} />)
    const dialog = screen.getByRole("dialog", { name: "Customize Glance" })
    expect(dialog).toHaveTextContent(
      "Choose which modules the rich welcome shows, in what order and size."
    )
    expect(within(dialog).getByTestId("welcome-glance-editor")).toBeInTheDocument()
  })

  it("closes through onOpenChange", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    render(<WelcomeGlanceEditorDialog open onOpenChange={onOpenChange} glance={makeGlance()} />)
    await user.keyboard("{Escape}")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
