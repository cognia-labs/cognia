/**
 * @jest-environment jsdom
 */

jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ settings: { customProviders: [] } }) },
}))

import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && typeof vars.count === "number") return `${key}:${vars.count}`
    return key
  },
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}))

const decryptMock = jest.fn()
const encryptMock = jest.fn()
const buildPackageMock = jest.fn()

jest.mock("@/lib/subscription/core/encrypted-package", () => {
  class FakePassphraseError extends Error {
    constructor() {
      super("wrong passphrase")
      this.name = "SubscriptionPassphraseError"
    }
  }
  return {
    buildSubscriptionPackage: (...args: unknown[]) => buildPackageMock(...args),
    encryptSubscriptionPackage: (...args: unknown[]) => encryptMock(...args),
    decryptSubscriptionPackage: (...args: unknown[]) => decryptMock(...args),
    SubscriptionPassphraseError: FakePassphraseError,
  }
})

import { SubscriptionPassphraseError as FakePassphraseError } from "@/lib/subscription/core/encrypted-package"

const applyMocks = {
  saveAccount: jest.fn(async (..._args: unknown[]) => undefined),
  setActiveAccount: jest.fn(async (..._args: unknown[]) => undefined),
}

class AccountChanged extends Error {}
let unlocked = "local_a"
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: { getState: () => ({ unlockedAccountId: unlocked }) },
}))
jest.mock("@/lib/subscription/core/transport", () => ({
  isSubscriptionAccountChanged: (error: unknown) => error instanceof AccountChanged,
  assertSubscriptionOwner: ({ owner }: { owner: string }) => {
    if (owner !== unlocked) throw new AccountChanged()
  },
  getActiveAccount: jest.fn(async () => ({ activeAccountId: null })),
  getProviderPreset: jest.fn(async () => null),
  listAccounts: jest.fn(async () => []),
  listSubscriptionProviderIds: jest.fn(async () => [
    "anthropic",
    "codex",
    "opencode",
    "commandcode",
  ]),
  listPresets: jest.fn(async () => []),
  saveProviderPreset: jest.fn(),
  setDefaultPreset: jest.fn(),
  getAccount: jest.fn(async () => null),
  saveAccount: (...args: unknown[]) => applyMocks.saveAccount(...args),
  setActiveAccount: (...args: unknown[]) => applyMocks.setActiveAccount(...args),
}))

jest.mock("@cognia/plugin-contract/types/subscription/index", () => ({
  ALL_PROVIDER_IDS: ["anthropic", "codex", "opencode"],
}))

import { ImportExportButtons } from "./import-export-buttons"

// The panel refuses to render in web mode (the credential vault is
// keychain-backed), so the suite has to declare itself desktop.
const TAURI_MARKER = "__TAURI_INTERNALS__"
function setDesktop(on: boolean) {
  if (on) {
    ;(window as unknown as Record<string, unknown>)[TAURI_MARKER] = {}
  } else {
    delete (window as unknown as Record<string, unknown>)[TAURI_MARKER]
  }
}
beforeAll(() => setDesktop(true))
afterAll(() => setDesktop(false))

beforeEach(() => {
  unlocked = "local_a"
  decryptMock.mockReset()
  encryptMock.mockReset()
  buildPackageMock.mockReset()
  applyMocks.saveAccount.mockClear()
  applyMocks.setActiveAccount.mockClear()
})

describe("ImportExportButtons import flow", () => {
  const openImportDialog = () => {
    fireEvent.click(screen.getByText("importButton"))
  }

  const selectFile = async () => {
    const fileInput = screen.getByLabelText("fileField") as HTMLInputElement
    const file = new File(["{}"], "backup.cogniabak.json", { type: "application/json" })
    // jsdom doesn't implement Blob.text() reliably — stub the file's text()
    // so the component's `await file.text()` resolves to a parseable JSON.
    ;(file as unknown as { text: () => Promise<string> }).text = () => Promise.resolve("{}")
    await userEvent.upload(fileInput, file)
  }

  it("renders the export and import buttons", () => {
    render(<ImportExportButtons />)
    expect(screen.getByText("exportButton")).toBeInTheDocument()
    expect(screen.getByText("importButton")).toBeInTheDocument()
  })

  it("shows the preview step after a successful decrypt", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: {
        anthropic: {
          schemaVersion: 4,
          accounts: [{ id: "a1", label: "Personal", email: "x@x", source: "oauth" }],
          activeAccountId: "a1",
          presets: [],
        },
      },
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => {
      expect(screen.getByTestId("import-preview")).toBeInTheDocument()
    })
    expect(screen.getByText(/Personal/)).toBeInTheDocument()
  })

  it("shows the preset badge when a vault has a preset", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: {
        codex: {
          schemaVersion: 4,
          accounts: [],
          activeAccountId: undefined,
          presets: [{ id: "p1", label: "AWS", baseUrl: "https://aws" }],
        },
      },
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => {
      expect(screen.getByText("preview.hasPreset")).toBeInTheDocument()
      expect(screen.getByText("preview.noAccounts")).toBeInTheDocument()
    })
  })

  it("applies the vaults only after the user clicks Apply on the preview", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: {
        anthropic: {
          schemaVersion: 4,
          accounts: [{ id: "a1", label: "Personal", email: "x@x", source: "oauth" }],
          activeAccountId: "a1",
          presets: [],
        },
      },
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => {
      expect(screen.getByText("preview.apply")).toBeInTheDocument()
    })
    expect(applyMocks.saveAccount).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("preview.apply"))
    await waitFor(() => {
      expect(applyMocks.saveAccount).toHaveBeenCalledTimes(1)
    })
  })

  it("does not import into an account switched to after the preview, and asks for the file again", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: { anthropic: { schemaVersion: 4, accounts: [{ id: "a1" }], presets: [] } },
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await screen.findByText("preview.apply")

    unlocked = "local_b"
    fireEvent.click(screen.getByText("preview.apply"))
    expect(await screen.findByText("importAccountChanged")).toBeInTheDocument()
    expect(applyMocks.saveAccount).not.toHaveBeenCalled()
    expect(screen.queryByTestId("import-preview")).not.toBeInTheDocument()
    expect(screen.getByText("preview.unlock")).toBeEnabled()
  })

  it("saves no file when the account changes during an export", async () => {
    encryptMock.mockResolvedValue({})
    const listAccounts = jest.requireMock("@/lib/subscription/core/transport")
      .listAccounts as jest.Mock
    listAccounts.mockImplementationOnce(async () => {
      unlocked = "local_b"
      return []
    })
    render(<ImportExportButtons />)
    fireEvent.click(screen.getByText("exportButton"))
    fireEvent.change(screen.getByLabelText("passphraseField"), { target: { value: "pw" } })
    fireEvent.change(screen.getByLabelText("passphraseConfirmField"), { target: { value: "pw" } })
    fireEvent.click(screen.getAllByText("exportButton").at(-1)!)
    expect(await screen.findByText("exportAccountChanged")).toBeInTheDocument()
    expect(encryptMock).not.toHaveBeenCalled()
  })

  it("surfaces a passphrase error and stays in idle on wrong passphrase", async () => {
    decryptMock.mockRejectedValueOnce(new FakePassphraseError())
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => {
      expect(screen.getByText("passphraseWrong")).toBeInTheDocument()
    })
    expect(screen.queryByTestId("import-preview")).not.toBeInTheDocument()
  })

  it("previews dynamic vaults, metadata-only custom providers, and modern presets", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: {
        "plugin:api": {
          schemaVersion: 4,
          accounts: [{ id: "a1", label: "Plugin account" }],
          presets: [{ id: "relay" }],
        },
      },
      customProviders: [{ id: "custom-example", name: "Custom Example" }],
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => expect(screen.getByText("Custom Example")).toBeInTheDocument())
    expect(screen.getByText("plugin:api")).toBeInTheDocument()
    expect(screen.getByText(/Plugin account/)).toBeInTheDocument()
    expect(screen.getByText("preview.hasPreset")).toBeInTheDocument()
  })

  it("shows metadata validation failures in the preview without writing accounts", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: { opencode: { schemaVersion: 4, accounts: [{ id: "a1" }], presets: [] } },
      customProviders: [
        {
          id: "openai",
          name: "Reserved",
          baseUrl: "https://example.com/v1",
          protocol: "openai",
          models: ["model"],
        },
      ],
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => expect(screen.getByText("preview.apply")).toBeInTheDocument())
    fireEvent.click(screen.getByText("preview.apply"))
    await waitFor(() => expect(screen.getByText("importFailed")).toBeInTheDocument())
    expect(applyMocks.saveAccount).not.toHaveBeenCalled()
    expect(screen.getByTestId("import-preview")).toBeInTheDocument()
  })

  it("renders an empty-vault preview when the file has no providers", async () => {
    decryptMock.mockResolvedValueOnce({
      manifest: { exportedAt: 0, schemaVersion: 2 },
      vaults: {},
    })
    render(<ImportExportButtons />)
    openImportDialog()
    await selectFile()
    fireEvent.click(screen.getByText("preview.unlock"))
    await waitFor(() => {
      expect(screen.getByText("preview.empty")).toBeInTheDocument()
    })
  })
})

describe("ImportExportButtons in web mode", () => {
  beforeEach(() => setDesktop(false))
  afterEach(() => setDesktop(true))

  it("shows the keychain banner instead of a surface that cannot work", () => {
    render(<ImportExportButtons />)
    expect(screen.getByText("webModeBanner")).toBeInTheDocument()
  })
})
