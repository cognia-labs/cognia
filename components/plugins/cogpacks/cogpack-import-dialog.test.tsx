/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string, vars?: Record<string, unknown>) => {
    const label =
      namespace === "plugins.cogpacks.import.agentPackages" ? `agentPackages.${key}` : key
    return vars ? `${label}:${JSON.stringify(vars)}` : label
  },
}))
jest.mock("@/hooks/plugins/use-permission-description", () => ({
  usePermissionDescription: () => (p: string) => p,
}))
const requestGrant = jest.fn(async (..._a: unknown[]) => null)
jest.mock("@/hooks/plugins/use-wasm-capability-grant", () => ({
  useWasmCapabilityGrant: () => ({ requestGrant, sheet: null, cancel: jest.fn() }),
}))
let mockWorkspaceRoot: string | null = null
jest.mock("@/hooks/plugins/use-workspace-root", () => ({
  useWorkspaceRoot: () => mockWorkspaceRoot,
}))
const planCogpackImport = jest.fn()
const applyCogpackImport = jest.fn()
jest.mock("@/lib/plugin/cogpack/import", () => ({
  ...jest.requireActual("@/lib/plugin/cogpack/import"),
  planCogpackImport: (...a: unknown[]) => planCogpackImport(...a),
  applyCogpackImport: (...a: unknown[]) => applyCogpackImport(...a),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn(), info: jest.fn() },
}))
const mockRequestPrompt = jest.fn()
jest.mock("@/lib/plugin/python/prepare-prompt-requests", () => ({
  requestPythonPreparePrompt: (id: string) => mockRequestPrompt(id),
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import {
  CogpackImportConflictError,
  CogpackImportIncompleteError,
} from "@/lib/plugin/cogpack/import"
import { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"

import { CogpackImportDialog } from "./cogpack-import-dialog"

const { toast } = jest.requireMock("sonner") as {
  toast: { success: jest.Mock; warning: jest.Mock; error: jest.Mock; info: jest.Mock }
}

function plan(overrides: Record<string, unknown> = {}) {
  const built = {
    inspected: {
      manifest: {
        id: "deep-writer",
        version: "2.0.0",
        name: "Deep writer",
        description: "Long form",
        members: [],
      },
      fingerprint: "f",
    },
    trust: { trust: "signed-unknown", fingerprint: "abcdef0123456789ff" },
    compatibility: { minHostVersion: "0.5.0", hostVersion: "0.4.0", satisfied: false },
    members: [
      {
        member: { id: "gh", name: "GH", version: "2.0.0", optional: false },
        manifest: { id: "gh", dependencies: { docs: "^1.0.0" } },
        status: "different-version",
        installedVersion: "1.0.0",
        installByDefault: true,
        install: jest.fn(),
        permissions: ["network:fetch"],
        optionalPermissions: [],
        missingBinaries: [
          { name: "docker", anyOf: "engine" },
          { name: "podman", anyOf: "engine" },
          { name: "rg" },
          { name: "ffmpeg", features: ["video"] },
        ],
        conflicts: [{ severity: "medium", message: "command:clash" }],
        secretFields: ["token"],
        reviewAfterInstall: false,
      },
      {
        member: { id: "shipped", name: "Shipped", version: "1.0.0", optional: true },
        status: "unavailable",
        unavailable: { reason: "builtin-missing" },
        installByDefault: false,
        permissions: [],
        optionalPermissions: [],
        missingBinaries: [],
        conflicts: [],
        secretFields: [],
        reviewAfterInstall: false,
      },
    ],
    agentPackages: [],
    piContext: null,
    installedPlugins: { gh: { version: "1.0.0", dependencies: {} } },
    missingDependencies: [{ pluginId: "gh", dependencyId: "docs", constraint: "^1.0.0" }],
    activation: {
      installed: [
        { id: "gh", version: "1.0.0", enabled: true, manifest: { id: "gh" } },
        { id: "games", version: "1.0.0", enabled: true, manifest: { id: "games" } },
      ],
      alwaysOn: [],
      isBlocked: () => false,
      services: new PluginServiceRegistry(),
    },
    ...overrides,
  }
  // The manifest names the members the plan resolved.
  const { manifest } = built.inspected
  return {
    ...built,
    inspected: {
      ...built.inspected,
      manifest: { ...manifest, members: built.members.map((item) => item.member) },
    },
  }
}

const file = { name: "deep-writer-2.0.0.cogpack", bytes: new Uint8Array([1]) }

beforeEach(() => {
  mockWorkspaceRoot = null
  jest.clearAllMocks()
})

describe("CogpackImportDialog", () => {
  const agentPackage = {
    key: "pi|project|npm:voice",
    action: "install",
    installByDefault: true,
    entry: {
      host: "pi",
      name: "Voice",
      scope: "project",
      source: { kind: "npm", spec: "npm:voice" },
    },
    command: "pi install -l npm:voice",
    degraded: false,
  } as const

  it("plans verified agent-only packs once, shows manual steps and applies only explicit choices", async () => {
    mockWorkspaceRoot = "/project"
    const inspected = {
      bytes: file.bytes,
      manifest: {
        ...plan().inspected.manifest,
        members: [],
        kind: "cognia.cogpack" as const,
        schemaVersion: 2 as const,
        agentPackages: [agentPackage.entry],
        compatibility: { minHostVersion: "0.4.0" },
      },
      embedded: new Map(),
      signed: true,
      fingerprint: "f",
    }
    const other = {
      ...agentPackage,
      key: "pi|user|npm:other",
      entry: {
        host: "pi",
        scope: "user",
        name: "Other",
        source: { kind: "npm", spec: "npm:other" },
      },
      command: null,
      degraded: true,
    }
    const manual = {
      ...agentPackage,
      key: "codex|user|voice",
      entry: {
        host: "codex",
        scope: "user",
        name: "Codex voice",
        source: { kind: "marketplace", spec: "voice", marketplace: "org/market" },
      },
      action: "manual",
      command: "codex plugin add voice",
      installByDefault: false,
    }
    planCogpackImport.mockResolvedValue(
      plan({
        inspected,
        members: [],
        missingDependencies: [],
        piContext: { cwd: mockWorkspaceRoot },
        agentPackages: [agentPackage, other, manual],
      })
    )
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: null,
      installed: [],
      failed: [],
      missing: [],
      unappliedSecrets: [],
      agentPackages: [
        {
          key: agentPackage.key,
          outcome: "failed",
          message: "not available",
          output: "pi exited 1",
        },
        { key: other.key, outcome: "skipped" },
        { key: manual.key, outcome: "manual" },
      ],
    })
    const onSwitch = jest.fn()
    render(
      <CogpackImportDialog
        file={{ ...file, inspected }}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={onSwitch}
      />
    )
    await screen.findByText("trust.signed-unknown")
    expect(planCogpackImport).toHaveBeenCalledTimes(1)
    expect(planCogpackImport).toHaveBeenCalledWith(inspected, undefined, {
      workspaceRoot: "/project",
    })
    expect(screen.queryByText("members")).not.toBeInTheDocument()
    expect(screen.getByText("agentPackages.agentOnly")).toBeVisible()
    expect(screen.getByText(/project.*\/project/)).toBeVisible()
    expect(screen.getByText(agentPackage.command)).toBeVisible()
    expect(screen.getByText(manual.command)).toBeVisible()
    expect(screen.getByText("org/market")).toBeVisible()
    expect(screen.getByText("cli.missingBody")).toBeVisible()
    const choices = screen.getAllByRole("checkbox", { name: /agentPackages.install/ })
    expect(choices).toHaveLength(2)
    choices.forEach((choice) => expect(choice).not.toBeChecked())
    fireEvent.click(choices[0])
    expect(applyCogpackImport).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await screen.findByText(/^resultTitle/)
    expect([...applyCogpackImport.mock.calls[0][1].installAgentPackages]).toEqual([
      agentPackage.key,
    ])
    expect(screen.getByText("agentPackages.failed")).toBeVisible()
    expect(screen.getByText("not available")).toBeVisible()
    expect(screen.getByText("pi exited 1")).toBeInTheDocument()
    expect(screen.getByText("agentPackages.skipped")).toBeVisible()
    expect(screen.getByText(manual.command)).toBeVisible()
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("agentPackages.warning"))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByTestId("cogpack-import-switch")).not.toBeInTheDocument()
    expect(onSwitch).not.toHaveBeenCalled()
  })

  it("rechecks the target workspace and never carries over installation consent", async () => {
    mockWorkspaceRoot = "/one"
    const withPi = plan({ agentPackages: [agentPackage], piContext: { cwd: mockWorkspaceRoot } })
    planCogpackImport.mockResolvedValueOnce(withPi).mockResolvedValueOnce(
      plan({
        agentPackages: [{ ...agentPackage, action: "needs-workspace", installByDefault: false }],
      })
    )
    const dialog = () => (
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    const { rerender } = render(dialog())
    fireEvent.click(await screen.findByRole("checkbox", { name: /agentPackages.install/ }))
    mockWorkspaceRoot = null
    rerender(dialog())
    await screen.findByText("agentPackages.needsWorkspace")
    expect(screen.queryByRole("checkbox", { name: /agentPackages.install/ })).toBeNull()
    expect(screen.queryByText(agentPackage.command)).toBeNull()
    expect(planCogpackImport).toHaveBeenLastCalledWith(file.bytes, undefined, {
      workspaceRoot: null,
    })
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: [],
      missing: [],
      unappliedSecrets: [],
      failed: [],
      agentPackages: [{ key: agentPackage.key, outcome: "needs-workspace" }],
    })
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await screen.findByText(/^resultTitle/)
    expect(applyCogpackImport.mock.calls[0][1].installAgentPackages).toEqual(new Set())
    expect(screen.getByTestId("cogpack-import-switch")).toBeVisible()
  })

  it("distinguishes an existing package from a settings-only Pi installation", async () => {
    const present = {
      ...agentPackage,
      key: "pi|project|npm:prior",
      entry: {
        ...agentPackage.entry,
        name: "Existing",
        source: { kind: "npm", spec: "npm:prior" },
      },
      action: "installed",
      command: null,
    }
    planCogpackImport.mockResolvedValue(
      plan({
        agentPackages: [present, { ...agentPackage, command: null, degraded: true }],
        piContext: { cwd: "/one" },
      })
    )
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: [],
      failed: [],
      missing: [],
      unappliedSecrets: [],
      agentPackages: [
        { key: present.key, outcome: "already-installed" },
        { key: agentPackage.key, outcome: "installed" },
      ],
    })
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await screen.findByText("agentPackages.alreadyInstalled")
    fireEvent.click(screen.getByRole("checkbox", { name: /agentPackages.install/ }))
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await screen.findByText("agentPackages.recorded")
    expect(screen.getByText("agentPackages.alreadyInstalled")).toBeVisible()
    expect(screen.queryByRole("checkbox")).toBeNull()
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("done"))
  })

  /** Start an import that ends when the test says so. */
  async function startImport() {
    planCogpackImport.mockResolvedValue(plan())
    let resolve!: (value: unknown) => void
    let reject!: (error: unknown) => void
    applyCogpackImport.mockReturnValue(
      new Promise((ok, fail) => {
        resolve = ok
        reject = fail
      })
    )
    const onOpenChange = jest.fn()
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={onOpenChange}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByTestId("cogpack-import-submit")).toBeEnabled())
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    const { signal, onProgress } = applyCogpackImport.mock.calls[0][2] as {
      signal: AbortSignal
      onProgress: (progress: { done: number; total: number }) => void
    }
    return { resolve, reject, signal, onProgress, onOpenChange }
  }

  it("cancels a running import and goes back to the review when nothing was installed", async () => {
    const { reject, signal, onProgress, onOpenChange } = await startImport()
    expect(signal.aborted).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    expect(signal.aborted).toBe(true)
    expect(screen.getByRole("button", { name: "cancelling" })).toBeDisabled()
    // Progress that still arrives does not bring the button back.
    act(() => onProgress({ done: 1, total: 2 }))
    expect(screen.getByRole("button", { name: "cancelling" })).toBeDisabled()
    await act(async () => reject(new PluginInstallCancelledError()))
    expect(toast.info).toHaveBeenCalledWith("cancelled")
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByTestId("cogpack-import-submit")).toBeEnabled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("shows what a cancelled import had already installed", async () => {
    const { resolve } = await startImport()
    fireEvent.click(screen.getByRole("button", { name: "cancel" }))
    await act(async () =>
      resolve({
        installId: "i",
        cancelled: true,
        cogsetId: "c",
        installed: ["other"],
        failed: [],
        agentPackages: [],
        missing: [{ pluginId: "gh", reason: "cancelled" }],
        unappliedSecrets: [],
      })
    )
    expect(screen.getByText(/^cancelledTitle/)).toBeVisible()
    expect(screen.getByText("reason.cancelled")).toBeVisible()
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("cancelledPartly"))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("lists secrets the import did not save and warns instead of reporting success", async () => {
    planCogpackImport.mockResolvedValue(plan())
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: [],
      failed: [],
      agentPackages: [],
      missing: [],
      unappliedSecrets: [{ pluginId: "gh", fields: ["token"], reason: "not-secret" }],
    })
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => `n:${id}`}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByTestId("cogpack-import-submit")).toBeEnabled())
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    const section = await screen.findByTestId("cogpack-import-unapplied-secrets")
    expect(section.textContent).toContain("n:gh: token")
    expect(section.textContent).toContain("unappliedSecretReason.not-secret")
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("doneWithUnappliedSecrets"))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("reviews trust, compatibility, members, dependencies and what turns off, then imports", async () => {
    planCogpackImport.mockResolvedValue(plan())
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: ["gh"],
      failed: [],
      agentPackages: [],
      missing: [{ pluginId: "shipped", reason: "builtin-missing" }],
      unappliedSecrets: [],
    })
    const onSwitch = jest.fn()
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => `n:${id}`}
        onSwitch={onSwitch}
      />
    )
    await waitFor(() => expect(screen.getByText("trust.signed-unknown")).toBeTruthy())
    expect(screen.getByText('compatibility:{"required":"0.5.0","current":"0.4.0"}')).toBeTruthy()
    expect(
      screen.getByText('status.different-version:{"installed":"1.0.0","version":"2.0.0"}')
    ).toBeTruthy()
    expect(screen.getByText("unavailable.builtin-missing")).toBeTruthy()
    expect(screen.getByText('missingBinaries:{"names":"docker or podman, rg"}')).toBeTruthy()
    expect(screen.getByText('missingFeatureBinaries:{"names":"ffmpeg"}')).toBeTruthy()
    expect(screen.getByText("command:clash")).toBeTruthy()
    expect(
      screen.getByText('dependency:{"plugin":"n:gh","dependency":"docs","constraint":"^1.0.0"}')
    ).toBeTruthy()
    // `gh` 2.0.0 cannot run without `docs`, so switching turns it off as well.
    expect(screen.getByText('disabledOnActivation:{"names":"n:games, n:gh"}')).toBeTruthy()

    fireEvent.change(screen.getByLabelText("token"), { target: { value: "s3cret" } })
    fireEvent.click(screen.getByText("trustSigner"))
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await waitFor(() => expect(screen.getByTestId("cogpack-import-missing")).toBeTruthy())
    const choices = applyCogpackImport.mock.calls[0][1]
    expect([...choices.install]).toEqual(["gh"])
    expect(choices.secrets).toEqual({ gh: { token: "s3cret" } })
    expect(choices.trustSigner).toBe(true)
    expect(choices.mode).toBe("new")
    // Git members are reviewed against their staged package, before install.
    const { reviewStagedWasm } = applyCogpackImport.mock.calls[0][2]
    const decision = { pluginId: "w", grantedPermissions: [], grantedPreopens: [] }
    requestGrant.mockResolvedValueOnce({ decision } as never)
    await expect(reviewStagedWasm({ manifest: { id: "w", type: "wasm" } })).resolves.toEqual(
      decision
    )
    expect(requestGrant).toHaveBeenLastCalledWith({
      manifest: { id: "w", type: "wasm" },
      authorFingerprint: undefined,
      persist: false,
    })
    await expect(reviewStagedWasm({ manifest: { id: "w", type: "wasm" } })).resolves.toBeNull()
    expect(toast.warning).toHaveBeenCalledWith('doneWithMissing:{"name":"Deep writer","count":1}')
    // ENV01: every installed member is offered its Python preparation.
    expect(mockRequestPrompt.mock.calls).toEqual([["gh"]])
    fireEvent.click(screen.getByTestId("cogpack-import-switch"))
    expect(onSwitch).toHaveBeenCalledWith("c")
  })

  it("keeps the installed version when the user unticks the pinned install", async () => {
    planCogpackImport.mockResolvedValue(plan())
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: [],
      failed: [],
      agentPackages: [],
      missing: [],
      unappliedSecrets: [],
    })
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() =>
      expect(screen.getByLabelText('installPinned:{"version":"2.0.0"}')).toBeTruthy()
    )
    fireEvent.click(screen.getByLabelText('installPinned:{"version":"2.0.0"}'))
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await waitFor(() => expect(applyCogpackImport).toHaveBeenCalled())
    expect([...applyCogpackImport.mock.calls[0][1].install]).toEqual([])
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('done:{"name":"Deep writer"}'))
  })

  it("shows how a same-version copy from elsewhere differs, and replaces it only when asked", async () => {
    const differing = (installedOrigin?: Record<string, unknown>) => ({
      member: {
        id: "mine",
        name: "Mine",
        version: "1.0.0",
        optional: false,
        source: { kind: "registry", registryUrl: "https://r.example", version: "1.0.0" },
      },
      status: "different-source",
      installedVersion: "1.0.0",
      revisionDifference: installedOrigin ? "source" : "unknown",
      ...(installedOrigin ? { installedOrigin } : {}),
      installByDefault: false,
      install: jest.fn(),
      permissions: ["network:fetch"],
      optionalPermissions: [],
      missingBinaries: [],
      conflicts: [],
      secretFields: [],
      reviewAfterInstall: false,
    })
    planCogpackImport.mockResolvedValue(
      plan({
        members: [differing({ kind: "local", via: "directory" })],
        missingDependencies: [],
      })
    )
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c",
      installed: ["mine"],
      failed: [],
      agentPackages: [],
      missing: [],
      unappliedSecrets: [],
    })
    const { unmount } = render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    const difference = await screen.findByTestId("cogpack-import-difference-mine")
    expect(difference.textContent).toBe(
      'revisionDifference.sourceyourCopysource.localcogpackCopysource.registry:{"version":"1.0.0"}'
    )
    expect(screen.getByText("status.different-source:{\"installed\":\"1.0.0\",\"version\":\"1.0.0\"}")).toBeTruthy()
    const replace = screen.getByLabelText("installPinnedRevision")
    expect(replace.getAttribute("aria-checked")).toBe("false")
    // Nothing to review until the user picks the cogpack's copy.
    expect(screen.queryByText('permissions:{"name":"Mine"}')).toBeNull()
    fireEvent.click(replace)
    expect(screen.getByText('permissions:{"name":"Mine"}')).toBeTruthy()
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await waitFor(() => expect(applyCogpackImport).toHaveBeenCalled())
    expect([...applyCogpackImport.mock.calls[0][1].install]).toEqual(["mine"])
    unmount()

    // An installed copy whose origin was never recorded says so.
    planCogpackImport.mockResolvedValue(
      plan({ members: [differing()], missingDependencies: [] })
    )
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    expect((await screen.findByTestId("cogpack-import-difference-mine")).textContent).toBe(
      'revisionDifference.unknownyourCopyunrecordedSourcecogpackCopysource.registry:{"version":"1.0.0"}'
    )
  })

  it("recomputes unmet dependencies as the user ticks and unticks members (I04)", async () => {
    const member = (id: string, version: string, dependencies: Record<string, string> = {}) => ({
      member: { id, name: id, version, optional: false },
      manifest: { id, dependencies },
      status: "different-version",
      installedVersion: "0.9.0",
      installByDefault: true,
      install: jest.fn(),
      permissions: [],
      optionalPermissions: [],
      missingBinaries: [],
      conflicts: [],
      secretFields: [],
      reviewAfterInstall: false,
    })
    planCogpackImport.mockResolvedValue(
      plan({
        // `app` needs `lib` ^2: the cogpack carries lib 1.0.0, this device has 2.1.0.
        members: [member("app", "1.0.0", { lib: "^2.0.0" }), member("lib", "1.0.0")],
        installedPlugins: {
          app: { version: "0.9.0", dependencies: {} },
          lib: { version: "2.1.0", dependencies: {} },
        },
      })
    )
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    const pinned =
      'dependencyPinned:{"plugin":"app","dependency":"lib","constraint":"^2.0.0","version":"1.0.0"}'
    expect(await screen.findByText(pinned)).toBeTruthy()
    // Keeping lib 2.1.0 satisfies it.
    fireEvent.click(screen.getAllByLabelText('installPinned:{"version":"1.0.0"}')[1])
    expect(screen.queryByTestId("cogpack-import-dependencies")).toBeNull()
  })

  it("blocks what the policy refuses", async () => {
    planCogpackImport.mockResolvedValue(
      plan({ trust: { trust: "unsigned", refusedBy: "signature-required" } })
    )
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByText("refused.signature-required")).toBeTruthy())
    expect((screen.getByTestId("cogpack-import-submit") as HTMLButtonElement).disabled).toBe(true)
  })

  it("offers to update an earlier import, with per-plugin choices", async () => {
    planCogpackImport.mockResolvedValue(
      plan({
        update: {
          cogset: { id: "c1", name: "My writer" },
          install: {},
          entries: [
            {
              pluginId: "gh",
              change: "repinned",
              previous: { version: "1.0.0" },
              next: { version: "2.0.0" },
              localEdited: true,
            },
            { pluginId: "same", change: "unchanged", localEdited: false },
          ],
        },
      })
    )
    applyCogpackImport.mockResolvedValue({
      installId: "i",
      cogsetId: "c1",
      installed: [],
      failed: [],
      agentPackages: [],
      missing: [],
      unappliedSecrets: [],
    })
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByTestId("cogpack-import-update")).toBeTruthy())
    expect(screen.getByText('change.repinned:{"from":"1.0.0","to":"2.0.0"}')).toBeTruthy()
    expect(screen.queryByText(/change.unchanged/)).toBeNull()
    fireEvent.click(screen.getByText("useNext"))
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await waitFor(() => expect(applyCogpackImport).toHaveBeenCalled())
    const choices = applyCogpackImport.mock.calls[0][1]
    expect(choices.mode).toBe("update")
    expect([...choices.useNext]).toEqual(["gh"])
  })

  describe("updating a cogset the user changed", () => {
    const item = (id: string, dependencies: Record<string, string> = {}) => ({
      member: { id, name: id, version: "2.0.0", optional: false },
      manifest: { id, dependencies },
      status: "different-version",
      installedVersion: "1.0.0",
      installByDefault: true,
      install: jest.fn(),
      permissions: [],
      optionalPermissions: [],
      missingBinaries: [],
      conflicts: [],
      secretFields: ["token"],
      reviewAfterInstall: false,
    })
    const entry = (pluginId: string, change: string, current?: Record<string, unknown>) => ({
      pluginId,
      change,
      previous: { id: pluginId, version: "1.0.0" },
      next: { id: pluginId, version: "2.0.0" },
      ...(current ? { current } : {}),
      localEdited: true,
    })
    /** `edited` has its own config, `gone` was removed; `edited` 2.0.0 needs `base`. */
    const open = async () => {
      planCogpackImport.mockResolvedValue(
        plan({
          members: [item("edited", { base: "^1.0.0" }), item("gone")],
          installedPlugins: { base: { version: "1.0.0", dependencies: {} } },
          activation: {
            installed: ["edited", "gone", "base"].map((id) => ({
              id,
              version: "1.0.0",
              enabled: true,
              manifest: { id },
            })),
            alwaysOn: [],
            isBlocked: () => false,
            services: new PluginServiceRegistry(),
          },
          update: {
            cogset: { id: "c1", name: "My writer" },
            install: {},
            entries: [
              entry("edited", "repinned", { pluginId: "edited", expectedVersion: "1.0.0" }),
              entry("gone", "unchanged"),
            ],
          },
        })
      )
      applyCogpackImport.mockResolvedValue({
        installId: "i",
        cogsetId: "c1",
        installed: [],
        failed: [],
        agentPackages: [],
        missing: [],
        unappliedSecrets: [],
      })
      render(
        <CogpackImportDialog
          file={file}
          onOpenChange={jest.fn()}
          pluginName={(id) => id}
          onSwitch={jest.fn()}
        />
      )
      await screen.findByTestId("cogpack-import-update")
    }
    const installTick = () => screen.queryAllByLabelText('installPinned:{"version":"2.0.0"}')
    const checked = (element: HTMLElement) => element.getAttribute("aria-checked") === "true"
    const useNext = (index: number) => screen.getAllByRole("checkbox", { name: /useNext/ })[index]
    const turnsOff = (names: string) =>
      screen.queryByText(`disabledOnActivation:${JSON.stringify({ names })}`)
    const submitted = async () => {
      fireEvent.click(screen.getByTestId("cogpack-import-submit"))
      await waitFor(() => expect(applyCogpackImport).toHaveBeenCalled())
      const choices = applyCogpackImport.mock.calls[0][1]
      return { ...choices, install: [...choices.install], useNext: [...choices.useNext] }
    }

    it("ties the install to the version the user keeps or takes (I03)", async () => {
      await open()
      // Kept local: `edited` stays at 1.0.0, `gone` stays out.
      expect(installTick().map(checked)).toEqual([false])
      expect(screen.queryByTestId("cogpack-import-member-gone")).toBeNull()

      fireEvent.click(useNext(0))
      expect(installTick().map(checked)).toEqual([true])
      // Both moves stay possible by hand, and the later choice wins.
      fireEvent.click(installTick()[0])
      expect(installTick().map(checked)).toEqual([false])
      fireEvent.click(useNext(0))
      fireEvent.click(useNext(0))
      expect(installTick().map(checked)).toEqual([true])

      fireEvent.click(useNext(1))
      expect(screen.getByTestId("cogpack-import-member-gone")).toBeVisible()
      fireEvent.change(screen.getAllByLabelText("token")[1], { target: { value: "s3cret" } })
      fireEvent.click(useNext(1))
      const choices = await submitted()
      expect(choices.install).toEqual(["edited"])
      expect(choices.useNext).toEqual(["edited"])
      expect(choices.secrets).toEqual({})
    })

    it("installs the cogpack's versions for a new cogset", async () => {
      await open()
      fireEvent.click(screen.getByText("importNew"))
      expect(installTick().map(checked)).toEqual([true, true])
      expect((await submitted()).install).toEqual(["edited", "gone"])
    })

    it("recomputes what switching turns off as the choices change (I04)", async () => {
      await open()
      // 1.0.0 needs nothing: `base` goes, and so does the plugin the user took out.
      expect(turnsOff("base, gone")).toBeVisible()
      // 2.0.0 needs `base`.
      fireEvent.click(installTick()[0])
      expect(turnsOff("gone")).toBeVisible()
      fireEvent.click(screen.getByText("importNew"))
      expect(screen.queryByText(/^disabledOnActivation/)).toBeNull()
    })
  })

  it("names the service a plugin will wait for before anything installs (C01)", async () => {
    const base = plan()
    planCogpackImport.mockResolvedValue({
      ...base,
      members: [
        { ...base.members[0], manifest: { id: "gh", requiresServices: { "auth.gh": "^1.0.0" } } },
      ],
    })
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    const section = await screen.findByTestId("cogpack-import-services")
    expect(section.textContent).toContain("missingServices")
    // The name the cogpack gives it: nothing installed is called that yet.
    expect(section.textContent).toContain("GH")
    expect(section.textContent).toContain('"service":"auth.gh"')
    // The installed 1.0.0 needs no service.
    fireEvent.click(screen.getByLabelText('installPinned:{"version":"2.0.0"}'))
    expect(screen.queryByTestId("cogpack-import-services")).toBeNull()
  })

  describe("an import that stopped (C03, C04, C05)", () => {
    const update = {
      cogset: { id: "c1", name: "My writer" },
      install: {},
      entries: [{ pluginId: "gh", change: "repinned", next: { id: "gh", version: "2.0.0" } }],
    }
    const stop = async (error: unknown, next: unknown) => {
      planCogpackImport.mockResolvedValueOnce(plan({ update })).mockResolvedValueOnce(next)
      applyCogpackImport.mockRejectedValueOnce(error)
      render(
        <CogpackImportDialog
          file={file}
          onOpenChange={jest.fn()}
          pluginName={(id) => `n:${id}`}
          onSwitch={jest.fn()}
        />
      )
      fireEvent.change(await screen.findByLabelText("token"), { target: { value: "s3cret" } })
      fireEvent.click(screen.getByTestId("cogpack-import-submit"))
      return screen.findByTestId("cogpack-import-notice")
    }

    it("shows the new differences when the cogset changed, and imports nothing by itself", async () => {
      const notice = await stop(
        new CogpackImportConflictError("changed", ["gh"]),
        plan({
          update: {
            ...update,
            entries: [
              {
                ...update.entries[0],
                current: { pluginId: "gh", config: { mine: 1 } },
                localEdited: true,
              },
            ],
          },
        })
      )
      expect(notice.textContent).toContain("conflict.changed")
      expect(notice.textContent).toContain('conflict.plugins:{"names":"n:gh"}')
      expect(notice.textContent).not.toContain("stoppedInstalled")
      expect(toast.warning).toHaveBeenCalledWith("conflict.changed")
      expect(planCogpackImport).toHaveBeenCalledTimes(2)
      expect(applyCogpackImport).toHaveBeenCalledTimes(1)
      // The user's own version is the choice offered, and not replaced unasked.
      expect(screen.getByRole("checkbox", { name: /useNext/ })).not.toBeChecked()
      expect(screen.getByLabelText('installPinned:{"version":"2.0.0"}')).not.toBeChecked()
      expect(screen.getByLabelText("token")).toHaveValue("s3cret")
    })

    it("offers a new cogset when the one it updates was deleted", async () => {
      const notice = await stop(new CogpackImportConflictError("deleted"), plan())
      expect(notice.textContent).toContain("conflict.deleted")
      expect(screen.queryByTestId("cogpack-import-update")).toBeNull()
      applyCogpackImport.mockRejectedValueOnce(new Error("stop here"))
      fireEvent.click(screen.getByTestId("cogpack-import-submit"))
      await waitFor(() => expect(applyCogpackImport).toHaveBeenCalledTimes(2))
      expect(applyCogpackImport.mock.calls[1][1].mode).toBe("new")
    })

    it("names what is installed already and does not pick it again", async () => {
      const notice = await stop(
        new CogpackImportIncompleteError(["gh"], [], new Error("quota")),
        // Discovery has not listed it yet, so the plan would install it again.
        plan({ update })
      )
      expect(notice.textContent).toContain("stoppedTitle")
      expect(notice.textContent).toContain('stoppedInstalled:{"names":"GH"}')
      expect(toast.error).toHaveBeenCalledWith("failed", { description: "quota" })
      expect(screen.getByLabelText('installPinned:{"version":"2.0.0"}')).not.toBeChecked()
    })
  })

  it("shows why a file could not be read, and toasts a failed import", async () => {
    planCogpackImport.mockRejectedValueOnce(new Error("Cogpack manifest is missing"))
    const { unmount } = render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Cogpack manifest is missing")
    )
    unmount()

    planCogpackImport.mockResolvedValue(plan({ trust: { trust: "trusted" } }))
    applyCogpackImport.mockRejectedValueOnce(new Error("boom"))
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByTestId("cogpack-import-submit")).toBeEnabled())
    fireEvent.click(screen.getByTestId("cogpack-import-submit"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("failed", { description: "boom" }))
    expect(screen.getByTestId("cogpack-import-submit")).toBeTruthy()
  })

  it("explains a file it cannot open in translated words, with the detail below", async () => {
    const { PackageFormatError } = jest.requireActual("@/lib/packaging/archive-path")
    planCogpackImport.mockRejectedValueOnce(
      new PackageFormatError("checksum-mismatch", "Cogpack file checksum mismatch: plugins/x/a.js")
    )
    render(
      <CogpackImportDialog
        file={file}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByText("invalid.checksum-mismatch")).toBeTruthy())
    expect(screen.getByText(`openFailed:{"file":"${file.name}"}`)).toBeTruthy()
    expect(screen.getByText("Cogpack file checksum mismatch: plugins/x/a.js")).toBeTruthy()

    planCogpackImport.mockRejectedValueOnce(new Error("disk on fire"))
    render(
      <CogpackImportDialog
        file={{ ...file }}
        onOpenChange={jest.fn()}
        pluginName={(id) => id}
        onSwitch={jest.fn()}
      />
    )
    await waitFor(() => expect(screen.getByText("invalid.unknown")).toBeTruthy())
  })
})
