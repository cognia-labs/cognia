/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { usePluginsStore } from "@/stores/plugins"
import { useDevProjectStore } from "@/stores/plugins/dev-project-store"

const mockStatus = jest.fn()
jest.mock("@/hooks/plugins/use-cognia-cli-status", () => ({
  useCogniaCliStatus: () => mockStatus(),
}))

const mockPickDirectory = jest.fn(async (): Promise<string | null> => "/work")
jest.mock("@/lib/files/file-bridge", () => ({
  pickDirectory: (...args: unknown[]) => mockPickDirectory(...(args as [])),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
const isTauriMock = jest.requireMock("@/lib/tauri").isTauri as jest.Mock

const mockLaunchCognia = jest.fn()
jest.mock("@/lib/terminal/run-cognia", () => ({
  launchCognia: (...args: unknown[]) => mockLaunchCognia(...args),
}))
jest.mock("@/stores/terminal/terminal-store", () => ({
  useTerminalStore: { getState: () => ({ setPanelOpen: jest.fn() }) },
}))

const mockPreview = jest.fn()
jest.mock("@/lib/plugin/local/install-from-directory", () => ({
  previewLocalManifest: (...args: unknown[]) => mockPreview(...args),
}))
const mockJoin = jest.fn(async (...parts: string[]) => parts.join("/"))
jest.mock("@tauri-apps/api/path", () => ({
  join: (...parts: string[]) => mockJoin(...parts),
}))

const mockWriteClipboard = jest.fn(async (_text: string) => {})
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: (text: string) => mockWriteClipboard(text),
}))

jest.mock("./cognia-cli-install-dialog", () => ({
  CogniaCliInstallDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="install-dialog-open" /> : null,
}))

const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

import {
  PluginScaffoldCard,
  SCAFFOLD_KINDS,
  isValidScaffoldId,
  scaffoldCommand,
} from "./plugin-scaffold-card"

const messages = enMessages.plugins.devtools.scaffold

function status(overrides: Record<string, unknown> = {}) {
  return {
    loading: false,
    installed: true,
    version: "0.18.2",
    path: "/usr/local/bin/cognia",
    detection: null,
    bridge: { running: true },
    supported: true,
    refresh: jest.fn(),
    ...overrides,
  }
}

function renderCard() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PluginScaffoldCard />
    </NextIntlClientProvider>
  )
}

async function fillAndPick(id = "my-plugin") {
  await userEvent.type(screen.getByTestId("plugin-scaffold-id"), id)
  await userEvent.click(screen.getByTestId("plugin-scaffold-pick-folder"))
  await waitFor(() =>
    expect(screen.getByTestId("plugin-scaffold-folder")).toHaveTextContent("/work")
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(true)
  mockStatus.mockReturnValue(status())
  mockPickDirectory.mockResolvedValue("/work")
  mockLaunchCognia.mockResolvedValue({ kind: "launched", sessionId: "terminal-1" })
  useDevProjectStore.getState().clearProject()
  usePluginsStore.setState({ devtoolsView: "manifest" })
})

describe("isValidScaffoldId", () => {
  // The CLI's `validate_name`: the manifest id rule, capped at 64.
  it.each(["my-plugin", "foo.bar_1", "0plugin", "a"])("accepts %s", (id) => {
    expect(isValidScaffoldId(id)).toBe(true)
  })

  it.each([
    "",
    "has space",
    "!banged",
    "Uppercase",
    "trailing-",
    "trailing_",
    "trailing.",
    "a".repeat(65),
  ])("rejects %j", (id) => {
    expect(isValidScaffoldId(id)).toBe(false)
  })

  it("keeps anything it accepts free of shell syntax", () => {
    for (const id of ["a;rm", "a$(x)", "a`x`", "a|b", "a&b", "a>b"]) {
      expect(isValidScaffoldId(id)).toBe(false)
    }
  })
})

describe("scaffoldCommand", () => {
  it("passes the id and the template on the command line", () => {
    expect(scaffoldCommand("my-plugin", "python")).toBe("plugin new my-plugin --kind python")
  })

  it("offers exactly the kinds the CLI accepts, in its order", () => {
    expect(SCAFFOLD_KINDS).toEqual([
      "ts",
      "glance",
      "library",
      "wasm",
      "python",
      "hybrid",
      "vscode-extension",
    ])
  })
})

describe("PluginScaffoldCard", () => {
  it("runs `cognia plugin new` in the chosen folder", async () => {
    renderCard()
    expect(screen.getByTestId("plugin-scaffold-run")).toBeDisabled()
    await fillAndPick()
    expect(screen.getByTestId("plugin-scaffold-command")).toHaveTextContent(
      "cognia plugin new my-plugin --kind ts"
    )
    await userEvent.click(screen.getByTestId("plugin-scaffold-run"))
    expect(mockLaunchCognia).toHaveBeenCalledWith(
      expect.objectContaining({ command: "plugin new my-plugin --kind ts", cwd: "/work" })
    )
    expect(await screen.findByTestId("plugin-scaffold-launched")).toHaveTextContent("my-plugin")
  })

  it("refuses an id the CLI would reject and says why", async () => {
    renderCard()
    await userEvent.type(screen.getByTestId("plugin-scaffold-id"), "My Plugin")
    await userEvent.click(screen.getByTestId("plugin-scaffold-pick-folder"))
    expect(screen.getByTestId("plugin-scaffold-id-error")).toHaveTextContent(
      messages.idInvalid.replace("{max}", "64")
    )
    expect(screen.getByTestId("plugin-scaffold-id")).toHaveAttribute("aria-invalid", "true")
    expect(screen.getByTestId("plugin-scaffold-run")).toBeDisabled()
    expect(screen.getByTestId("plugin-scaffold-copy")).toBeDisabled()
  })

  it("opens the scaffolded project and moves to the session view", async () => {
    mockPreview.mockResolvedValue({ name: "My Plugin" })
    renderCard()
    await fillAndPick()
    await userEvent.click(screen.getByTestId("plugin-scaffold-run"))
    await userEvent.click(await screen.findByTestId("plugin-scaffold-open-project"))

    await waitFor(() => expect(useDevProjectStore.getState().projectDir).toBe("/work/my-plugin"))
    expect(mockJoin).toHaveBeenCalledWith("/work", "my-plugin")
    expect(mockPreview).toHaveBeenCalledWith("/work/my-plugin")
    expect(useDevProjectStore.getState().projectName).toBe("My Plugin")
    expect(usePluginsStore.getState().devtoolsView).toBe("session")
    expect(mockToast.success).toHaveBeenCalled()
  })

  it("says the project is not there yet instead of assuming the wizard finished", async () => {
    mockPreview.mockRejectedValue(new Error("plugin.json not found"))
    renderCard()
    await fillAndPick()
    await userEvent.click(screen.getByTestId("plugin-scaffold-run"))
    await userEvent.click(await screen.findByTestId("plugin-scaffold-open-project"))

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        messages.projectMissing.replace("{path}", "/work/my-plugin")
      )
    )
    expect(useDevProjectStore.getState().projectDir).toBeNull()
    expect(usePluginsStore.getState().devtoolsView).toBe("manifest")
  })

  it.each([
    [{ kind: "denied" }, messages.launchDenied],
    [
      { kind: "error", message: "no shell" },
      messages.launchFailed.replace("{message}", "no shell"),
    ],
  ])("reports a launch that did not start (%o)", async (outcome, expected) => {
    mockLaunchCognia.mockResolvedValue(outcome)
    renderCard()
    await fillAndPick()
    await userEvent.click(screen.getByTestId("plugin-scaffold-run"))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(expected))
    expect(screen.queryByTestId("plugin-scaffold-launched")).not.toBeInTheDocument()
  })

  it("copies the command for the developer's own terminal", async () => {
    renderCard()
    await userEvent.type(screen.getByTestId("plugin-scaffold-id"), "my-plugin")
    await userEvent.click(screen.getByTestId("plugin-scaffold-copy"))
    expect(mockWriteClipboard).toHaveBeenCalledWith("cognia plugin new my-plugin --kind ts")
    expect(mockToast.success).toHaveBeenCalledWith(messages.copied)
  })

  it("offers the install dialog when the CLI is missing", async () => {
    mockStatus.mockReturnValue(status({ installed: false }))
    renderCard()
    expect(screen.getByTestId("plugin-scaffold-cli-missing")).toHaveTextContent(messages.cliMissing)
    expect(screen.queryByTestId("plugin-scaffold-run")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: messages.installCli }))
    expect(screen.getByTestId("install-dialog-open")).toBeInTheDocument()
  })

  it("says it is still looking for the CLI while the probe runs", () => {
    mockStatus.mockReturnValue(status({ loading: true, installed: false }))
    renderCard()
    expect(screen.getByTestId("plugin-scaffold-probing")).toBeInTheDocument()
  })

  it("off the desktop app, keeps the command copyable and says where to run it", async () => {
    isTauriMock.mockReturnValue(false)
    mockStatus.mockReturnValue(status({ supported: false, installed: false, loading: false }))
    renderCard()
    expect(screen.getByTestId("plugin-scaffold-desktop-only")).toHaveTextContent(
      messages.desktopOnly
    )
    expect(screen.queryByTestId("plugin-scaffold-pick-folder")).not.toBeInTheDocument()
    expect(screen.queryByTestId("plugin-scaffold-run")).not.toBeInTheDocument()
    await userEvent.type(screen.getByTestId("plugin-scaffold-id"), "web-plugin")
    await userEvent.click(screen.getByTestId("plugin-scaffold-copy"))
    expect(mockWriteClipboard).toHaveBeenCalledWith("cognia plugin new web-plugin --kind ts")
  })
})
