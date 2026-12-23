/**
 * @jest-environment jsdom
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}))

const mockCaptureTarget = jest.fn()
jest.mock("@/lib/data/restore-target", () => {
  const actual = jest.requireActual<typeof import("@/lib/data/restore-target")>(
    "@/lib/data/restore-target"
  )
  return {
    ...actual,
    captureRestoreTarget: () => mockCaptureTarget() ?? actual.captureRestoreTarget(),
  }
})

// Avoid pulling Tauri's plugin-dialog into jsdom — the editor only uses it
// behind an `isTauri()` guard which is false in tests.
jest.mock("@tauri-apps/plugin-dialog", () => ({
  open: jest.fn(),
}))

// The custom-mode store import resolves Zustand persistence; mock it to a
// minimal shape so the editor renders.
jest.mock("@/stores/agent/custom-mode-store", () => ({
  useCustomModeStore: <T,>(selector: (s: { customModes: Record<string, never> }) => T) =>
    selector({ customModes: {} }),
}))

import { PromptPresetsSection } from "./prompt-presets-section"
import { createPreset, listPresets } from "@/lib/db/prompt-presets"
import { DatabaseScopeChangedError, getDb } from "@/lib/db/schema"
import { buildDomainExport } from "@/lib/data/domain"
import { toast } from "sonner"

const restoreDb = setupDbTestFixture()
beforeEach(restoreDb)

describe("PromptPresetsSection", () => {
  it("renders the seeded built-ins on first launch", async () => {
    render(<PromptPresetsSection />)
    await waitFor(() => {
      expect(screen.getByText("General Assistant")).toBeInTheDocument()
      expect(screen.getByText("Code Expert")).toBeInTheDocument()
    })
  })

  it("opens the editor when 'New preset' is clicked", async () => {
    const user = userEvent.setup()
    render(<PromptPresetsSection />)
    await screen.findByText("General Assistant")
    // safeT() echoes the fallback string when the i18n mock returns the key.
    await user.click(screen.getByRole("button", { name: /new preset/i }))
    // Editor surfaces a textarea for the system prompt body.
    expect(screen.getByPlaceholderText(/you are/i)).toBeInTheDocument()
  })

  it("filters via the search box", async () => {
    const user = userEvent.setup()
    await getDb().promptPresets.clear()
    await act(async () => {
      await createPreset({ name: "Alpha Helper", content: "x" })
      await createPreset({ name: "Beta Worker", content: "y" })
    })
    render(<PromptPresetsSection />)
    await screen.findByText("Alpha Helper")
    await user.type(screen.getByPlaceholderText(/search presets/i), "Beta")
    await waitFor(() => {
      expect(screen.queryByText("Alpha Helper")).not.toBeInTheDocument()
      expect(screen.getByText("Beta Worker")).toBeInTheDocument()
    })
  })

  it("renders empty state when filters yield nothing", async () => {
    const user = userEvent.setup()
    await getDb().promptPresets.clear()
    await act(async () => {
      await createPreset({ name: "Anything", content: "x" })
    })
    render(<PromptPresetsSection />)
    await screen.findByText("Anything")
    await user.type(screen.getByPlaceholderText(/search presets/i), "zzzz-no-match")
    await waitFor(() => {
      expect(screen.getByText(/no presets match/i)).toBeInTheDocument()
    })
  })

  it("shows the 'no presets yet' empty state when the table is empty", async () => {
    await act(async () => {
      await getDb().promptPresets.clear()
    })
    render(<PromptPresetsSection />)
    await waitFor(() => {
      expect(screen.getByText(/no presets yet/i)).toBeInTheDocument()
    })
  })

  it("seeded built-ins are present in the live query", async () => {
    const all = await listPresets()
    expect(all.filter((p) => p.isBuiltIn)).toHaveLength(12)
  })
})

describe("PromptPresetsSection import", () => {
  it("adds nothing to the account that became active while the file was read", async () => {
    await createPreset({ name: "Mine", content: "x" })
    const { container } = render(<PromptPresetsSection />)
    await screen.findByText("Mine")
    const original = getDb().name
    const target = { databaseName: original, databaseEpoch: 0 }
    let active = true
    mockCaptureTarget.mockReturnValueOnce({
      ...target,
      isActive: () => active,
      assertActive: () => {
        if (!active) throw new DatabaseScopeChangedError(original, "another account")
      },
    })
    const file = {
      text: async () => {
        active = false
        const exported = await buildDomainExport("promptPresets")
        exported.payload.promptPresets![0].id = "from-the-file"
        return JSON.stringify(exported)
      },
    }
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("restoreTargetChanged"))
    expect(await getDb().promptPresets.get("from-the-file")).toBeUndefined()
  })
})
