/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ArtifactAppInstall } from "@/types/artifact-app/install"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/artifact-app/flag", () => ({
  currentArtifactAppsUnavailableReason: jest.fn(() => null),
}))
jest.mock("@/lib/artifact-app/native", () => ({
  hostArtifactAppNative: () => ({ kind: "native" }),
}))
jest.mock("@/lib/artifact-app/operations", () => ({
  ...jest.requireActual("@/lib/artifact-app/operations"),
  completeInstall: jest.fn(async () => undefined),
  importAppData: jest.fn(async () => undefined),
  repairEntry: jest.fn(async () => undefined),
  rollbackApp: jest.fn(async () => undefined),
  uninstallApp: jest.fn(async () => undefined),
}))
jest.mock("@/lib/artifact-app/data", () => ({
  ...jest.requireActual("@/lib/artifact-app/data"),
  exportAppData: jest.fn(async () => ({ kind: "cognia-artifact-app-data", entries: [] })),
}))
const mockPublishImport = jest.fn()
jest.mock("./publish-dialog", () => {
  mockPublishImport()
  return { PublishDialog: () => null }
})
jest.mock("@/lib/artifact-app/requests", () => ({ requestPublishDialog: jest.fn() }))
jest.mock("@/lib/files/file-bridge", () => ({ saveFileAs: jest.fn(async () => true) }))
const installsRef: { current: readonly ArtifactAppInstall[] | null } = { current: [] }
jest.mock("./use-artifact-app", () => ({
  ...jest.requireActual("./use-artifact-app"),
  useArtifactAppInstalls: () => installsRef.current,
  usePublication: () => ({ sourceVersion: 2 }),
}))
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: (select: (state: unknown) => unknown) =>
    select({ artifacts: { a1: { id: "a1", version: 3 } } }),
}))
import { toast } from "sonner"
import { currentArtifactAppsUnavailableReason } from "@/lib/artifact-app/flag"
import {
  importAppData,
  repairEntry,
  rollbackApp,
  uninstallApp,
} from "@/lib/artifact-app/operations"
import { requestPublishDialog } from "@/lib/artifact-app/requests"
import { saveFileAs } from "@/lib/files/file-bridge"
import ArtifactAppsSection from "./artifact-apps-section"

const install = (overrides: Partial<ArtifactAppInstall> = {}): ArtifactAppInstall => ({
  installId: "i1",
  artifactId: "a1",
  sessionId: "s1",
  publicationId: "p2",
  fallbackPublicationId: "p1",
  state: "installed",
  operationGeneration: 3,
  displayName: "Todos",
  icon: { kind: "tile", glyph: "T", background: "#2563eb" },
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

async function openActions(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: 'section.actions:{"name":"Todos"}' }))
}

// jsdom's File has no text().
beforeAll(() => {
  if (!File.prototype.text) {
    File.prototype.text = function text(this: File) {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(this)
      })
    }
  }
})

beforeEach(() => {
  installsRef.current = [install()]
  jest.clearAllMocks()
})

describe("<ArtifactAppsSection />", () => {
  it("lists each app with what it runs and whether the artifact moved on", () => {
    render(<ArtifactAppsSection />)
    const row = screen.getByTestId("artifact-app-row")
    expect(row).toHaveTextContent("Todos")
    expect(row).toHaveTextContent("section.state.installed")
    expect(row).toHaveTextContent('section.publishedVersion:{"version":2}')
    expect(row).toHaveTextContent("section.sourceAhead")
  })

  it("shows the empty state, and why apps are unavailable", () => {
    installsRef.current = []
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValueOnce("platform-pending")
    render(<ArtifactAppsSection />)
    // The header reads `artifactApp.section`; the mock returns keys relative to it.
    expect(screen.getByText("emptyTitle")).toBeInTheDocument()
    expect(screen.getByText("unavailable.platform-pending")).toBeInTheDocument()
  })

  it("publishes, rolls back both ways and repairs", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppsSection />)
    expect(mockPublishImport).not.toHaveBeenCalled()
    await openActions(user)
    expect(mockPublishImport).toHaveBeenCalled()
    await user.click(screen.getByRole("menuitem", { name: "section.publish" }))
    expect(requestPublishDialog).toHaveBeenCalledWith("a1")
    await openActions(user)
    await user.click(screen.getByRole("menuitem", { name: "section.rollbackCode" }))
    await openActions(user)
    await user.click(screen.getByRole("menuitem", { name: "section.rollbackCodeAndData" }))
    expect((rollbackApp as jest.Mock).mock.calls).toEqual([
      ["i1", { withData: false }],
      ["i1", { withData: true }],
    ])
    await openActions(user)
    await user.click(screen.getByRole("menuitem", { name: "section.repair" }))
    await waitFor(() => expect(repairEntry).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith('section.repairDone:{"name":"Todos"}')
  })

  it("offers no rollback without a fallback, and no publish or repair where apps are off", async () => {
    const user = userEvent.setup()
    installsRef.current = [install({ fallbackPublicationId: undefined })]
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue("build")
    render(<ArtifactAppsSection />)
    await openActions(user)
    for (const name of ["section.rollbackCode", "section.publish", "section.repair"]) {
      expect(screen.queryByRole("menuitem", { name })).toBeNull()
    }
    expect(screen.getByRole("menuitem", { name: "section.exportData" })).toBeInTheDocument()
    expect(screen.getByRole("menuitem", { name: "section.uninstall" })).toBeInTheDocument()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue(null)
  })

  // Rule 7: the native side is not built, so every build reports `build`. The
  // section says apps are not available in this build, and an install left
  // half-done keeps "Finish installing" inert while export and uninstall stay.
  it("labels a build without apps and leaves an interrupted install inert", async () => {
    const user = userEvent.setup()
    installsRef.current = [install({ state: "installing" })]
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue("build")
    render(<ArtifactAppsSection />)
    expect(screen.getByText("unavailable.build")).toBeInTheDocument()
    await openActions(user)
    const finish = screen.getByRole("menuitem", { name: "section.finishInstall" })
    expect(finish).toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("menuitem", { name: "section.exportData" })).toBeInTheDocument()
    expect(screen.getByRole("menuitem", { name: "section.uninstall" })).toBeInTheDocument()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue(null)
  })

  it("uninstalls only after confirming", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppsSection />)
    await openActions(user)
    await user.click(screen.getByRole("menuitem", { name: "section.uninstall" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent('section.uninstallTitle:{"name":"Todos"}')
    await user.click(within(dialog).getByRole("button", { name: "section.uninstallConfirm" }))
    await waitFor(() =>
      expect(uninstallApp).toHaveBeenCalledWith("i1", { native: { kind: "native" } })
    )
  })

  it("exports the data to a file", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppsSection />)
    await openActions(user)
    await user.click(screen.getByRole("menuitem", { name: "section.exportData" }))
    await waitFor(() => expect(saveFileAs).toHaveBeenCalled())
    expect((saveFileAs as jest.Mock).mock.calls[0][0]).toMatchObject({
      defaultName: "Todos.cognia-app-data.json",
    })
    expect(toast.success).toHaveBeenCalledWith("section.exportDone")
  })

  it("imports a checked file after confirming, and refuses another app's", async () => {
    const user = userEvent.setup()
    render(<ArtifactAppsSection />)
    const input = screen.getByTestId("artifact-app-import-file")
    const file = (artifactId: string) =>
      new File(
        [JSON.stringify({ kind: "cognia-artifact-app-data", artifactId, entries: [["k", 1]] })],
        "data.json",
        { type: "application/json" }
      )
    await user.upload(input, file("other"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("errors.other_app"))
    await user.upload(input, file("a1"))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent('section.importDescription:{"count":1}')
    await user.click(within(dialog).getByRole("button", { name: "section.importConfirm" }))
    await waitFor(() =>
      expect(importAppData).toHaveBeenCalledWith("i1", [["k", 1]], { native: { kind: "native" } })
    )
  })

  it("finishes an interrupted uninstall", async () => {
    const user = userEvent.setup()
    installsRef.current = [install({ state: "removing" })]
    render(<ArtifactAppsSection />)
    await openActions(user)
    expect(screen.queryByRole("menuitem", { name: "section.uninstall" })).toBeNull()
    await user.click(screen.getByRole("menuitem", { name: "section.finishUninstall" }))
    await waitFor(() => expect(uninstallApp).toHaveBeenCalled())
  })
})
