/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () =>
    Object.assign(
      (key: string, vars?: Record<string, unknown>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key,
      { has: () => false }
    ),
}))
jest.mock("@/lib/db/plugins", () => ({
  listPlugins: async () => [],
  getPlugin: async () => null,
}))

const installFromGitMock = jest.fn()
const installWasmPluginFromGitMock = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ installWasmPluginFromGit: installWasmPluginFromGitMock }),
}))
// Preserve the real GitToolchainMissingError class so `instanceof` checks work.
jest.mock("@/lib/plugin/package/git-installer", () => {
  const actual = jest.requireActual("@/lib/plugin/package/git-installer")
  return {
    ...actual,
    installFromGit: (...args: unknown[]) => installFromGitMock(...args),
  }
})

const requestGrantMock = jest.fn()
jest.mock("@/hooks/plugins/use-wasm-capability-grant", () => ({
  useWasmCapabilityGrant: () => ({
    sheet: null,
    requestGrant: (...args: unknown[]) => requestGrantMock(...args),
  }),
}))

import { PluginWasmFromGitDialog } from "./plugin-wasm-from-git-dialog"
import { GitToolchainMissingError } from "@/lib/plugin/package/git-installer"

const sampleResult = {
  manifest: {
    id: "demo.wasm",
    name: "Demo",
    version: "0.1.0",
    description: "x",
    type: "wasm",
    capabilities: [],
    wasmMain: "main.wasm",
    wasm: { apiVersion: "0.1.0" },
  },
  path: "/plugins/demo.wasm",
  authorFingerprint: "abcd",
}

beforeEach(() => {
  installFromGitMock.mockReset()
  installWasmPluginFromGitMock.mockReset().mockImplementation(async (args, review) => {
    const staged = await installFromGitMock(args)
    return (await review(staged)) ? staged : null
  })
  requestGrantMock.mockReset()
  requestGrantMock.mockResolvedValue({
    decision: { pluginId: sampleResult.manifest.id, grantedPermissions: [], grantedPreopens: [] },
    preopens: [],
  })
})

describe("PluginWasmFromGitDialog", () => {
  it("B15 does not report installation or close after capability review is cancelled", async () => {
    installFromGitMock.mockResolvedValue(sampleResult)
    requestGrantMock.mockResolvedValue(null)
    const onInstalled = jest.fn()
    const onOpenChange = jest.fn()
    render(<PluginWasmFromGitDialog open onInstalled={onInstalled} onOpenChange={onOpenChange} />)
    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.click(screen.getByRole("button", { name: "install" }))
    await waitFor(() => expect(requestGrantMock).toHaveBeenCalled())
    expect(requestGrantMock).toHaveBeenCalledWith(expect.objectContaining({ persist: false }))
    await waitFor(() => expect(screen.getByLabelText("repoUrlLabel")).toBeInTheDocument())
    expect(onInstalled).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
  it("does not render when closed", () => {
    render(<PluginWasmFromGitDialog open={false} onOpenChange={() => {}} />)
    expect(screen.queryByText("title")).not.toBeInTheDocument()
  })

  it("renders repo URL + branch inputs when open", () => {
    render(<PluginWasmFromGitDialog open onOpenChange={() => {}} />)
    expect(screen.getByLabelText("repoUrlLabel")).toBeInTheDocument()
    expect(screen.getByLabelText("branchLabel")).toBeInTheDocument()
  })

  it("shows an empty-URL error and does not install", () => {
    render(<PluginWasmFromGitDialog open onOpenChange={() => {}} />)
    fireEvent.click(screen.getByText("install"))
    expect(screen.getByRole("alert")).toHaveTextContent("emptyError")
    expect(installFromGitMock).not.toHaveBeenCalled()
  })

  it("installs, requests the capability grant, and closes on success", async () => {
    installFromGitMock.mockResolvedValue(sampleResult)
    const onOpenChange = jest.fn()
    const onInstalled = jest.fn()
    render(<PluginWasmFromGitDialog open onOpenChange={onOpenChange} onInstalled={onInstalled} />)
    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.change(screen.getByLabelText("branchLabel"), { target: { value: "dev" } })
    fireEvent.click(screen.getByText("install"))
    await waitFor(() => expect(installFromGitMock).toHaveBeenCalled())
    expect(installFromGitMock).toHaveBeenCalledWith({
      repoUrl: "https://github.com/owner/repo",
      branch: "dev",
    })
    await waitFor(() => expect(requestGrantMock).toHaveBeenCalled())
    expect(onInstalled).toHaveBeenCalledWith(sampleResult)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders toolchain-missing help when the build toolchain is absent", async () => {
    installFromGitMock.mockRejectedValue(
      new GitToolchainMissingError("is cargo-component installed")
    )
    render(<PluginWasmFromGitDialog open onOpenChange={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.click(screen.getByText("install"))
    await waitFor(() => expect(screen.getByText("toolchainMissingTitle")).toBeInTheDocument())
    expect(screen.getByText("toolchainMissingHint")).toBeInTheDocument()
  })

  it("renders a generic error on other failures", async () => {
    installFromGitMock.mockRejectedValue(new Error("clone failed"))
    render(<PluginWasmFromGitDialog open onOpenChange={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.click(screen.getByText("install"))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("clone failed"))
  })

  // A multi-line clone/build error under a phone keyboard used to push the
  // buttons off screen. The content is capped at the dynamic viewport and the
  // stage body is the one scroller between a fixed header and footer.
  it("bounds DialogContent to the viewport with one scroll body", async () => {
    installFromGitMock.mockRejectedValue(
      new Error("clone failed: https://github.com/owner/a-very-long-unbroken-repository-name")
    )
    render(<PluginWasmFromGitDialog open onOpenChange={jest.fn()} />)
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveClass("flex", "flex-col", "max-h-[85dvh]")
    const body = screen.getByTestId("wasm-from-git-dialog-body")
    expect(body).toHaveClass("min-h-0", "flex-1", "overflow-y-auto")
    expect(dialog.querySelector("[data-slot='dialog-header']")).toHaveClass("shrink-0")
    expect(dialog.querySelector("[data-slot='dialog-footer']")).toHaveClass("shrink-0")

    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.click(screen.getByText("install"))
    const alert = await screen.findByRole("alert")
    expect(body).toContainElement(alert)
    expect(screen.getByText(/unbroken-repository-name/)).toHaveClass("break-words", "min-w-0")
  })

  it("omits branch when left blank", async () => {
    installFromGitMock.mockResolvedValue(sampleResult)
    render(<PluginWasmFromGitDialog open onOpenChange={jest.fn()} />)
    fireEvent.change(screen.getByLabelText("repoUrlLabel"), {
      target: { value: "https://github.com/owner/repo" },
    })
    fireEvent.click(screen.getByText("install"))
    await waitFor(() => expect(installFromGitMock).toHaveBeenCalled())
    expect(installFromGitMock).toHaveBeenCalledWith({
      repoUrl: "https://github.com/owner/repo",
      branch: undefined,
    })
    expect(installWasmPluginFromGitMock).toHaveBeenCalledWith(
      { repoUrl: "https://github.com/owner/repo", branch: undefined },
      expect.any(Function)
    )
  })
})
