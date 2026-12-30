/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import type { UpdateResult } from "@/lib/plugin/lifecycle/updater"
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) => {
    if (vars && typeof vars.count === "number") return `${key}:${vars.count}`
    if (key === "versionChange" && vars) return `v${vars.from} → v${vars.to}`
    if (vars && typeof vars.name === "string") return `${key}:${vars.name}`
    return key
  },
}))

import { PluginUpdateDialog, __resetPluginUpdateClientForTests } from "./plugin-update-dialog"

beforeEach(() => {
  __resetPluginUpdateClientForTests(null)
})

function makeClient(
  updates: Array<{
    pluginId: string
    currentVersion: string
    latestVersion: string
  }> = []
) {
  return {
    checkForUpdatesDetailed: jest.fn(async () => ({
      updates,
      checkedIds: new Set<string>(["gamma"]),
      failedIds: new Set<string>(),
      missingIds: new Set<string>(),
    })),
    installUpdate: jest.fn(async (pluginId: string, newVersion: string): Promise<UpdateResult> => ({
      success: true,
      pluginId,
      previousVersion: "1.0.0",
      newVersion,
      duration: 0,
    })),
    cancelUpdate: jest.fn(),
    onProgress: jest.fn(() => () => undefined),
  }
}

describe("PluginUpdateDialog", () => {
  it("revokes Install all when the route changes during the first install", async () => {
    const client = makeClient(
      ["first", "next"].map((pluginId) => ({
        pluginId,
        currentVersion: "1.0.0",
        latestVersion: "2.0.0",
      }))
    )
    const pending = Promise.withResolvers<UpdateResult>()
    client.installUpdate.mockReturnValueOnce(pending.promise)
    __resetPluginUpdateClientForTests(client)
    const close = jest.fn()
    render(<PluginUpdateDialog open onClose={close} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "installAll" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "installAll" }))
    await waitFor(() => expect(client.installUpdate).toHaveBeenCalledTimes(1))
    await act(async () => {
      await runRuntimeTargetTransition(async () => {})
      pending.resolve({
        success: true,
        pluginId: "first",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 1,
      })
    })
    expect(client.installUpdate).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })
  it("drops the previous target immediately and keeps installation disabled after a failed check", async () => {
    const client = makeClient([
      { pluginId: "first", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    __resetPluginUpdateClientForTests(client)
    const { rerender } = render(<PluginUpdateDialog open pluginId="first" onClose={() => {}} />)
    await screen.findByRole("button", { name: "install" })
    client.checkForUpdatesDetailed.mockRejectedValueOnce(new Error("offline"))
    rerender(<PluginUpdateDialog open pluginId="second" onClose={() => {}} />)
    expect(screen.queryByRole("button", { name: "install" })).toBeNull()
    expect(screen.getByRole("button", { name: "installAll" })).toBeDisabled()
    expect(await screen.findByRole("alert")).toHaveTextContent("offline")
    expect(screen.queryByText("upToDateSingle")).toBeNull()
    expect(client.installUpdate).not.toHaveBeenCalled()
  })

  it("separates unavailable and missing registry entries from up-to-date results", async () => {
    const client = makeClient()
    client.checkForUpdatesDetailed.mockResolvedValueOnce({
      updates: [],
      checkedIds: new Set(["gone"]),
      failedIds: new Set(["down"]),
      missingIds: new Set(["gone"]),
    })
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    expect(await screen.findByText("checkFailed")).toBeVisible()
    expect(screen.getByText("missing")).toBeVisible()
    expect(screen.queryByText("upToDate")).toBeNull()
  })

  it("shows restoration and restart requirements for the affected plugin", async () => {
    const client = makeClient([
      { pluginId: "first", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate.mockResolvedValueOnce({
      pluginId: "first",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      success: false,
      error: "activation failed",
      duration: 1,
      rollback: { attempted: true, succeeded: true },
      requiresRestart: true,
    })
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    fireEvent.click(await screen.findByRole("button", { name: "install" }))
    expect(await screen.findByText(/restored/)).toBeVisible()
    expect(screen.getByText(/restartRequired/)).toBeVisible()
  })

  it("says which programs the new version needs", async () => {
    const client = makeClient([
      { pluginId: "first", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate.mockResolvedValueOnce({
      pluginId: "first",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      success: true,
      duration: 1,
      missingPrograms: [{ name: "ffmpeg" }],
    })
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    fireEvent.click(await screen.findByRole("button", { name: "install" }))
    expect(await screen.findByText("programsMissing:first")).toBeVisible()
    expect(screen.queryByText("upToDate")).not.toBeInTheDocument()
  })

  it("cancels the running update, shows no error and stops the batch (I10)", async () => {
    const client = makeClient([
      { pluginId: "first", currentVersion: "1.0.0", latestVersion: "2.0.0" },
      { pluginId: "second", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    let finish!: (value: UpdateResult) => void
    client.installUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await screen.findAllByRole("button", { name: "install" })
    fireEvent.click(screen.getByRole("button", { name: "installAll" }))
    fireEvent.click(await screen.findByRole("button", { name: "cancel" }))
    await waitFor(() => expect(client.cancelUpdate).toHaveBeenCalledWith("first"))
    expect(screen.getByRole("button", { name: "cancelling" })).toBeDisabled()
    await act(async () => {
      finish({
        success: false,
        cancelled: true,
        pluginId: "first",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 0,
        error: "Update cancelled for first",
      })
    })
    expect(screen.queryByRole("alert")).toBeNull()
    expect(client.installUpdate).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole("button", { name: "install" })).toHaveLength(2)
  })

  it("clears the previous error as soon as a retry starts", async () => {
    const client = makeClient([
      { pluginId: "retry", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    const result: UpdateResult = {
      success: false,
      pluginId: "retry",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      duration: 0,
      error: "Old failure",
    }
    client.installUpdate.mockResolvedValueOnce(result)
    let finish!: (value: UpdateResult) => void
    client.installUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    const button = await screen.findByRole("button", { name: "install" })
    fireEvent.click(button)
    expect(await screen.findByRole("alert")).toHaveTextContent("Old failure")
    fireEvent.click(button)
    await waitFor(() => expect(client.installUpdate).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await act(async () => finish({ ...result, success: true, error: undefined }))
  })
  it("keeps a refused single update and shows the error (U22)", async () => {
    const client = makeClient([
      { pluginId: "refused", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate.mockResolvedValue({
      success: false,
      pluginId: "refused",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      duration: 0,
      error: "Restart required",
    })
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    fireEvent.click(await screen.findByRole("button", { name: "install" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Restart required")
    expect(screen.getByText("refused")).toBeInTheDocument()
    expect(screen.getByText("availableCount:1")).toBeInTheDocument()
  })

  it("removes only succeeded rows from install-all (U22)", async () => {
    const client = makeClient([
      { pluginId: "succeeded", currentVersion: "1.0.0", latestVersion: "2.0.0" },
      { pluginId: "refused", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate
      .mockResolvedValueOnce({
        success: true,
        pluginId: "succeeded",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 0,
      })
      .mockResolvedValueOnce({
        success: false,
        pluginId: "refused",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 0,
        error: "Permission review required",
      })
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await screen.findByText("succeeded")
    fireEvent.click(screen.getByRole("button", { name: "installAll" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Permission review required")
    expect(screen.queryByText("succeeded")).not.toBeInTheDocument()
    expect(screen.getByText("refused")).toBeInTheDocument()
  })
  it("shows the up-to-date message when no updates are available", async () => {
    const client = makeClient([])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(client.checkForUpdatesDetailed).toHaveBeenCalled())
    expect(screen.getByText("upToDate")).toBeInTheDocument()
  })

  it("renders update entries returned by the client", async () => {
    const client = makeClient([
      { pluginId: "alpha", currentVersion: "1.0.0", latestVersion: "1.1.0" },
      { pluginId: "beta", currentVersion: "0.5.0", latestVersion: "0.6.0" },
    ])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText("alpha")).toBeInTheDocument())
    expect(screen.getByText("beta")).toBeInTheDocument()
    expect(screen.getByText("availableCount:2")).toBeInTheDocument()
    // The version delta renders from currentVersion → latestVersion (an earlier
    // fromVersion/toVersion mismatch showed "v undefined → v undefined").
    expect(screen.getByText("v1.0.0 → v1.1.0")).toBeInTheDocument()
  })

  it("install-all calls installUpdate with the latest version for every entry", async () => {
    const client = makeClient([
      { pluginId: "alpha", currentVersion: "1.0.0", latestVersion: "1.1.0" },
    ])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText("alpha")).toBeInTheDocument())
    fireEvent.click(screen.getByText("installAll"))
    await waitFor(() => expect(client.installUpdate).toHaveBeenCalledWith("alpha", "1.1.0"))
  })

  it("close button invokes onClose", async () => {
    const client = makeClient([])
    __resetPluginUpdateClientForTests(client)
    const onClose = jest.fn()
    render(<PluginUpdateDialog open onClose={onClose} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "recheck" })).toBeEnabled())
    fireEvent.click(screen.getByText("close"))
    expect(onClose).toHaveBeenCalled()
  })

  it("applies mobile-first w-[95vw] width to DialogContent", async () => {
    __resetPluginUpdateClientForTests(makeClient([]))
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "recheck" })).toBeEnabled())
    const dialog = screen.getByRole("dialog")
    expect(dialog.className).toContain("w-[95vw]")
  })

  // `dvh`, not `vh`: on a phone `vh` is measured with the browser chrome
  // retracted, so a `vh` cap can still run under the toolbar.
  it("caps DialogContent at the dynamic viewport with a fixed header and footer", async () => {
    const client = makeClient([])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(client.checkForUpdatesDetailed).toHaveBeenCalled())
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveClass("flex", "flex-col", "max-h-[85dvh]")
    expect(dialog).not.toHaveClass("max-h-[85vh]")
    expect(dialog.querySelector("[data-slot='dialog-header']")).toHaveClass("shrink-0")
    expect(dialog.querySelector("[data-slot='dialog-footer']")).toHaveClass("shrink-0")
    // The list keeps its own `min-h-0 flex-1` scroller, the one that flexes.
    expect(dialog.querySelector("[data-slot='scroll-area']")).toHaveClass("min-h-0", "flex-1")
  })

  it("names each update by the plugin's display name, falling back to its id", async () => {
    const { usePluginStore } = await import("@/stores/plugin-runtime/plugin-store")
    usePluginStore.setState((state) => ({
      ...state,
      plugins: {
        ...state.plugins,
        alpha: { manifest: { id: "alpha", name: "Alpha Tools", version: "1.0.0" } },
      } as never,
    }))
    const client = makeClient([
      { pluginId: "alpha", currentVersion: "1.0.0", latestVersion: "1.1.0" },
      { pluginId: "beta", currentVersion: "2.0.0", latestVersion: "2.1.0" },
    ])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText("Alpha Tools")).toBeInTheDocument())
    expect(screen.getByText("beta")).toBeInTheDocument()
  })

  it("scopes the check to one plugin when opened from its detail view", async () => {
    const client = makeClient([])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open pluginId="gamma" onClose={() => {}} />)
    await waitFor(() => expect(client.checkForUpdatesDetailed).toHaveBeenCalledWith(["gamma"]))
    fireEvent.click(screen.getByRole("button", { name: "recheck" }))
    await waitFor(() => expect(client.checkForUpdatesDetailed).toHaveBeenCalledTimes(2))
    expect(client.checkForUpdatesDetailed).toHaveBeenLastCalledWith(["gamma"])
    expect(screen.getByText("titleSingle:gamma")).toBeInTheDocument()
    expect(screen.getByText("descriptionSingle")).toBeInTheDocument()
    expect(screen.getByText("upToDateSingle")).toBeInTheDocument()
  })

  it("checks every plugin when no plugin is given", async () => {
    const client = makeClient([])
    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(client.checkForUpdatesDetailed).toHaveBeenCalledWith(undefined))
    expect(screen.getByText("title")).toBeInTheDocument()
  })

  it("shows widened scope review details and retries with approvalKey on confirmation (A11)", async () => {
    const client = makeClient([
      { pluginId: "wasm-a", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate
      .mockResolvedValueOnce({
        success: false,
        pluginId: "wasm-a",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 0,
        error: "PLUGIN_UPDATE_PERMISSION_REVIEW_REQUIRED: wasm.fs.preopens",
        reviewRequired: {
          pluginId: "wasm-a",
          targetVersion: "2.0.0",
          widenedScopes: ["wasm.fs.preopens"],
          details: {
            permissions: [],
            networkAccess: false,
            shellCommands: [],
            readPaths: [],
            writePaths: [],
            wasmPreopens: ["/extra/new-dir"],
          },
          approvalKey: "key-v2",
        },
      })
      .mockResolvedValueOnce({
        success: true,
        pluginId: "wasm-a",
        previousVersion: "1.0.0",
        newVersion: "2.0.0",
        duration: 0,
      })

    __resetPluginUpdateClientForTests(client)
    render(<PluginUpdateDialog open onClose={() => {}} />)

    const installBtn = await screen.findByRole("button", { name: "install" })
    fireEvent.click(installBtn)
    const region = await screen.findByRole("region", { name: "scopeReview.title" })
    expect(region).toBeInTheDocument()
    // Outer Install button stays disabled while a scope review is pending, and
    // Install All skips rows awaiting explicit scope approval.
    expect(installBtn).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "installAll" }))
    expect(client.installUpdate).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "scopeReview.approveAndInstall" }))

    await waitFor(() =>
      expect(client.installUpdate).toHaveBeenLastCalledWith("wasm-a", "2.0.0", {
        approvedScopeReview: { approvalKey: "key-v2" },
      })
    )
    await waitFor(() => expect(screen.queryByRole("region")).not.toBeInTheDocument())
  })

  it("clears pending scope reviews on recheck and when closed (A11)", async () => {
    const client = makeClient([
      { pluginId: "wasm-b", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate.mockResolvedValue({
      success: false,
      pluginId: "wasm-b",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      duration: 0,
      reviewRequired: {
        pluginId: "wasm-b",
        targetVersion: "2.0.0",
        widenedScopes: ["wasm.fs.preopens"],
        details: {
          permissions: [],
          networkAccess: false,
          shellCommands: [],
          readPaths: [],
          writePaths: [],
          wasmPreopens: ["/extra/dir"],
        },
        approvalKey: "key-b",
      },
    })
    __resetPluginUpdateClientForTests(client)
    const { rerender } = render(<PluginUpdateDialog open onClose={() => {}} />)
    fireEvent.click(await screen.findByRole("button", { name: "install" }))
    expect(await screen.findByRole("region", { name: "scopeReview.title" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "recheck" }))
    await waitFor(() => expect(screen.queryByRole("region")).not.toBeInTheDocument())

    fireEvent.click(await screen.findByRole("button", { name: "install" }))
    expect(await screen.findByRole("region", { name: "scopeReview.title" })).toBeInTheDocument()

    rerender(<PluginUpdateDialog open={false} onClose={() => {}} />)
    rerender(<PluginUpdateDialog open onClose={() => {}} />)
    await waitFor(() => expect(screen.queryByRole("region")).not.toBeInTheDocument())
  })

  it("resets busyId and stops installAll when closed and reopened while an install is in flight", async () => {
    let resolveFirst!: (value: {
      success: boolean
      pluginId: string
      previousVersion: string
      newVersion: string
      duration: number
    }) => void
    const client = makeClient([
      { pluginId: "p-1", currentVersion: "1.0.0", latestVersion: "2.0.0" },
      { pluginId: "p-2", currentVersion: "1.0.0", latestVersion: "2.0.0" },
    ])
    client.installUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    __resetPluginUpdateClientForTests(client)

    const { rerender } = render(<PluginUpdateDialog open onClose={() => {}} />)
    await screen.findByText("p-1")
    fireEvent.click(screen.getByRole("button", { name: "installAll" }))
    await waitFor(() => expect(client.installUpdate).toHaveBeenCalledTimes(1))

    // Close and reopen while the first install is still pending.
    rerender(<PluginUpdateDialog open={false} onClose={() => {}} />)
    rerender(<PluginUpdateDialog open onClose={() => {}} />)
    await screen.findByText("p-1")

    // The reopened dialog must not remain wedged with disabled buttons.
    const installButtons = screen.getAllByRole("button", { name: "install" })
    expect(installButtons[0]).toBeEnabled()
    expect(screen.getByRole("button", { name: "recheck" })).toBeEnabled()

    // Settling the stale in-flight install must not continue installAll onto p-2.
    resolveFirst({
      success: true,
      pluginId: "p-1",
      previousVersion: "1.0.0",
      newVersion: "2.0.0",
      duration: 10,
    })
    await waitFor(() => expect(screen.getByRole("button", { name: "recheck" })).toBeEnabled())
    expect(client.installUpdate).toHaveBeenCalledTimes(1)
  })
})
