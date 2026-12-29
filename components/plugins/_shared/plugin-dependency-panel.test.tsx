import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { PluginDependencyPanel } from "./plugin-dependency-panel"

const useLiveQueryMock = jest.fn()
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (...args: unknown[]) => useLiveQueryMock(...args),
}))

const detectCliMock = jest.fn()
jest.mock("@/lib/cli-bridge/detect-cli", () => ({
  ...jest.requireActual("@/lib/cli-bridge/detect-cli"),
  detectCli: (...args: unknown[]) => detectCliMock(...args),
}))

const runProgramInstallMock = jest.fn()
jest.mock("@/hooks/plugins/run-program-install", () => ({
  canRunProgramInstall: () => true,
  runProgramInstall: (...args: unknown[]) => runProgramInstallMock(...args),
}))
jest.mock("@/components/terminal/terminal-instance", () => ({
  TerminalInstance: ({ sessionId }: { sessionId: string }) => <div>terminal {sessionId}</div>,
}))
jest.mock("@/lib/platform/os", () => ({
  ...jest.requireActual("@/lib/platform/os"),
  detectDesktopOsFamily: () => "macos",
}))

const messages = {
  plugins: {
    dependencies: {
      title: "Dependencies",
      pluginDeps: "Plugins",
      binaries: "Required tools",
      pythonDeps: "Python packages",
      installed: "Installed",
      missing: "Missing",
      optional: "optional",
      detected: "found",
      notFound: "not found",
      checking: "checking…",
      minVersion: "≥ {version}",
      openDependencyAria: "Open {name}",
    },
  },
}

function renderPanel(
  manifest: Partial<PluginManifest>,
  onOpenDependency?: (pluginId: string) => void
) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <PluginDependencyPanel
        manifest={manifest as PluginManifest}
        onOpenDependency={onOpenDependency}
      />
    </NextIntlClientProvider>
  )
}

describe("PluginDependencyPanel", () => {
  beforeEach(() => {
    useLiveQueryMock.mockReturnValue([{ id: "dep.installed" }])
    detectCliMock.mockResolvedValue({ available: false, version: null, path: null, error: "web" })
  })
  afterEach(() => jest.clearAllMocks())

  it("renders nothing when the manifest declares no dependencies", () => {
    const { container } = renderPanel({})
    expect(container.firstChild).toBeNull()
  })

  it("marks plugin deps installed / missing", () => {
    renderPanel({
      dependencies: { "dep.installed": "^1.0.0", "dep.absent": "^2.0.0" },
    })
    expect(screen.getByTestId("dep-dep.installed")).toHaveTextContent("Installed")
    expect(screen.getByTestId("dep-dep.absent")).toHaveTextContent("Missing")
  })

  it("probes required binaries and shows the detected version", async () => {
    detectCliMock.mockResolvedValue({
      available: true,
      version: "2.43.0",
      path: "/usr/bin/git",
      error: null,
    })
    renderPanel({ requires: { binaries: [{ name: "git", minVersion: "2.0.0" }] } })
    await waitFor(() => expect(screen.getByTestId("binary-git")).toHaveTextContent("2.43.0"))
    expect(detectCliMock).toHaveBeenCalledWith("git")
  })

  it("flags a missing binary", async () => {
    detectCliMock.mockResolvedValue({ available: false, version: null, path: null, error: "web" })
    renderPanel({ requires: { binaries: [{ name: "cognia" }] } })
    await waitFor(() => expect(screen.getByTestId("binary-cognia")).toHaveTextContent("not found"))
  })

  it("does not show a program the plugin works without as a problem", async () => {
    detectCliMock.mockResolvedValue({ available: false, version: null, path: null, error: "web" })
    renderPanel({ requires: { binaries: [{ name: "tool", optional: true }] } })
    const row = screen.getByTestId("binary-tool")
    await waitFor(() => expect(row).toHaveTextContent("not found"))
    expect(row).toHaveTextContent("optional")
    expect(row.querySelector(".text-destructive")).toBeNull()
  })

  it("shows only what this system needs, and one program of a group as enough", async () => {
    detectCliMock.mockImplementation(async (name: string) => ({
      available: name === "podman",
      version: name === "podman" ? "5.0.0" : null,
    }))
    renderPanel({
      requires: {
        binaries: [
          { name: "adb", platforms: ["windows"] },
          { name: "docker", anyOf: "runtime" },
          { name: "podman", anyOf: "runtime" },
        ],
      },
    })
    await waitFor(() => expect(screen.getByTestId("binary-podman")).toHaveTextContent("5.0.0"))
    expect(screen.queryByTestId("binary-adb")).not.toBeInTheDocument()
    const docker = screen.getByTestId("binary-docker")
    expect(docker).toHaveTextContent("not needed")
    expect(docker).toHaveTextContent("One of these is enough: docker, podman.")
    expect(docker.querySelector(".text-destructive")).toBeNull()
  })

  it("installs a missing program and sees it once it is there", async () => {
    jest.useFakeTimers()
    try {
      let installed = false
      detectCliMock.mockImplementation(async (name: string) => ({
        available: name === "brew" || installed,
        version: name === "brew" || !installed ? null : "7.1.0",
      }))
      runProgramInstallMock.mockResolvedValue({
        sessionId: "session-1",
        ended: Promise.resolve(false),
      })
      renderPanel({
        requires: {
          features: [{ id: "video", label: "Video export" }],
          binaries: [{ name: "ffmpeg", features: ["video"], packages: { homebrew: "ffmpeg" } }],
        },
      })
      await act(async () => jest.advanceTimersByTimeAsync(1))
      const row = screen.getByTestId("binary-ffmpeg")
      expect(row).toHaveTextContent("Only needed for: Video export.")
      expect(row).toHaveTextContent("brew install ffmpeg")
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Install ffmpeg in a terminal" }))
      })
      expect(runProgramInstallMock).toHaveBeenCalledWith(
        "ffmpeg",
        "brew install ffmpeg",
        expect.any(Number)
      )
      installed = true
      await act(async () => jest.advanceTimersByTimeAsync(4_000))
      expect(row).toHaveTextContent("7.1.0")
      expect(screen.queryByRole("button")).not.toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })

  it("lists python dependencies", () => {
    renderPanel({ pythonDependencies: ["requests>=2", "numpy"] })
    expect(screen.getByText("requests>=2")).toBeInTheDocument()
    expect(screen.getByText("numpy")).toBeInTheDocument()
  })

  it("renders dependencies as divided rows, not package cards", () => {
    renderPanel({ dependencies: { "dep.installed": "^1.0.0" } })
    const row = screen.getByTestId("dep-dep.installed")
    expect(row.tagName).toBe("LI")
    expect(row).toHaveTextContent("^1.0.0")
    expect(row.className).not.toMatch(/rounded|border(?!-)/)
  })

  it("names an installed dependency by its display name, keeping the id beside it", async () => {
    const { usePluginStore } = await import("@/stores/plugin-runtime/plugin-store")
    usePluginStore.setState((state) => ({
      ...state,
      plugins: {
        ...state.plugins,
        "dep.installed": { manifest: { id: "dep.installed", name: "Office Kit", version: "1" } },
      } as never,
    }))
    renderPanel({ dependencies: { "dep.installed": "^1.0.0" } })
    const row = screen.getByTestId("dep-dep.installed")
    expect(row).toHaveTextContent("Office Kit")
    expect(row).toHaveTextContent("dep.installed")
  })

  it("opens an installed dependency only when the host asks for it", () => {
    const onOpen = jest.fn()
    renderPanel({ dependencies: { "dep.installed": "^1.0.0", "dep.absent": "^2.0.0" } }, onOpen)
    screen.getByTestId("dep-dep.installed").querySelector("button")!.click()
    expect(onOpen).toHaveBeenCalledWith("dep.installed")
    // A missing dependency has no detail to open.
    expect(screen.getAllByRole("button")).toHaveLength(1)
  })
})
