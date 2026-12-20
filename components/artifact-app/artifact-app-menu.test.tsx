/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("@/lib/artifact-app/flag", () => ({
  currentArtifactAppsUnavailableReason: jest.fn(() => null),
}))
jest.mock("@/lib/artifact-app/installs", () => ({ inStandaloneTarget: jest.fn(() => true) }))
jest.mock("@/lib/artifact-app/native", () => ({
  hostArtifactAppNative: () => ({ kind: "native" }),
}))
jest.mock("@/lib/artifact-app/operations", () => ({
  completeInstall: jest.fn(async () => undefined),
  uninstallApp: jest.fn(async () => undefined),
}))
const mockPublishImport = jest.fn()
jest.mock("./publish-dialog", () => {
  mockPublishImport()
  return { PublishDialog: () => null }
})
jest.mock("@/lib/artifact-app/requests", () => ({ requestPublishDialog: jest.fn() }))
jest.mock("./install-dialog", () => ({
  InstallDialog: ({ open }: { open: boolean }) => (open ? <div>install dialog</div> : null),
}))
const installRef: { current: unknown } = { current: undefined }
jest.mock("./use-artifact-app", () => ({
  ...jest.requireActual("./use-artifact-app"),
  useArtifactAppInstall: () => installRef.current,
}))
const artifacts: Record<string, unknown> = {}
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: (select: (state: unknown) => unknown) => select({ artifacts }),
}))
import { currentArtifactAppsUnavailableReason } from "@/lib/artifact-app/flag"
import { inStandaloneTarget } from "@/lib/artifact-app/installs"
import { completeInstall, uninstallApp } from "@/lib/artifact-app/operations"
import { requestPublishDialog } from "@/lib/artifact-app/requests"
import ArtifactAppMenu from "./artifact-app-menu"

const renderMenu = () => render(<ArtifactAppMenu formFactor="row" context={{ artifactId: "a1" }} />)

beforeEach(() => {
  installRef.current = undefined
  artifacts.a1 = { id: "a1", type: "html", title: "Todos", version: 1 }
  jest.clearAllMocks()
})

describe("<ArtifactAppMenu />", () => {
  it("offers install for an HTML artifact where apps are offered", async () => {
    const user = userEvent.setup()
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    await user.click(screen.getByRole("menuitem", { name: "menu.install" }))
    expect(screen.getByText("install dialog")).toBeInTheDocument()
  })

  it.each([
    [
      "a document artifact",
      () => (artifacts.a1 = { id: "a1", type: "document", title: "x", version: 1 }),
    ],
    [
      "a build without apps",
      () => (currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue("build"),
    ],
    ["a connected Host", () => (inStandaloneTarget as jest.Mock).mockReturnValue(false)],
  ])("is absent for %s that is not installed", (_label, arrange) => {
    arrange()
    renderMenu()
    expect(screen.queryByTestId("artifact-app-menu-trigger")).toBeNull()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue(null)
    ;(inStandaloneTarget as jest.Mock).mockReturnValue(true)
  })

  it("is absent while the installed set is unknown", () => {
    installRef.current = null
    renderMenu()
    expect(screen.queryByTestId("artifact-app-menu-trigger")).toBeNull()
  })

  it("publishes and manages an installed app", async () => {
    const user = userEvent.setup()
    installRef.current = { installId: "i1", state: "installed", displayName: "Todos" }
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    expect(mockPublishImport).toHaveBeenCalled()
    expect(screen.getByText('menu.installedAs:{"name":"Todos"}')).toBeInTheDocument()
    await user.click(screen.getByRole("menuitem", { name: "menu.publish" }))
    expect(requestPublishDialog).toHaveBeenCalledWith("a1")
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    await user.click(screen.getByRole("menuitem", { name: "menu.manage" }))
    expect(push).toHaveBeenCalledWith("/settings?section=artifact-apps")
  })

  it("still lets an app made before the flag went off be managed, not published", async () => {
    const user = userEvent.setup()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue("build")
    installRef.current = { installId: "i1", state: "installed", displayName: "Todos" }
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    expect(screen.queryByRole("menuitem", { name: "menu.publish" })).toBeNull()
    expect(screen.getByRole("menuitem", { name: "menu.manage" })).toBeInTheDocument()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue(null)
  })

  // Rule 7: the native side is not built, so every build reports `build`. An
  // install left half-done (an earlier development build) is labelled inert,
  // and "Finish installing" cannot reach the missing entry command.
  it("labels a build without apps inert and leaves an interrupted install unfinishable", async () => {
    const user = userEvent.setup()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue("build")
    installRef.current = { installId: "i1", state: "installing", displayName: "Todos" }
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    expect(screen.getByTestId("artifact-app-menu-unavailable")).toHaveTextContent(
      "menu.unavailable.build"
    )
    const finish = screen.getByRole("menuitem", { name: "menu.finishInstall" })
    expect(finish).toHaveAttribute("aria-disabled", "true")
    await user.click(finish)
    expect(completeInstall).not.toHaveBeenCalled()
    ;(currentArtifactAppsUnavailableReason as jest.Mock).mockReturnValue(null)
  })

  it("shows no unavailable label where apps are offered", async () => {
    const user = userEvent.setup()
    installRef.current = { installId: "i1", state: "installed", displayName: "Todos" }
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    expect(screen.queryByTestId("artifact-app-menu-unavailable")).toBeNull()
  })

  it("finishes an interrupted install or uninstall", async () => {
    const user = userEvent.setup()
    installRef.current = { installId: "i1", state: "installing", displayName: "Todos" }
    const { unmount } = renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    await user.click(screen.getByRole("menuitem", { name: "menu.finishInstall" }))
    expect(completeInstall).toHaveBeenCalledWith(
      "i1",
      expect.objectContaining({ native: { kind: "native" } })
    )
    unmount()
    installRef.current = { installId: "i1", state: "removing", displayName: "Todos" }
    renderMenu()
    await user.click(screen.getByTestId("artifact-app-menu-trigger"))
    await user.click(screen.getByRole("menuitem", { name: "menu.finishUninstall" }))
    expect(uninstallApp).toHaveBeenCalledWith("i1", { native: { kind: "native" } })
  })
})
