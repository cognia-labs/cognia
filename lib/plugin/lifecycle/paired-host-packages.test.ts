const mockTauri = jest.fn(() => false)
jest.mock("@/lib/native/utils", () => ({ canUseTauriInvoke: () => mockTauri() }))
const mockMirrored = jest.fn(() => true)
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored(),
}))

/** One Host connection: what it answers, and the leases it was asked for. */
const mockAuthorize = jest.fn(async () => {})
const mockCall = jest.fn(
  async (_command: string, _args: Record<string, unknown>): Promise<unknown> => null
)
const mockScopes = jest.fn()
let mockLeased = false
jest.mock("@/lib/tauri/interactive-approval", () => {
  class InteractiveApprovalRequiredError extends Error {
    constructor(readonly code = "interactive_approval_required") {
      super(code)
    }
  }
  return {
    InteractiveApprovalRequiredError,
    createInteractiveApprovalScope: (operations: string[]) => {
      mockScopes(operations)
      return {
        clear: () => {},
        authorize: async () => {
          await mockAuthorize()
          mockLeased = true
        },
        call: async (command: string, args: Record<string, unknown>) => {
          if (!mockLeased) throw new InteractiveApprovalRequiredError()
          return mockCall(command, args)
        },
      }
    },
  }
})
const mockSync = jest.fn(async (_options: unknown) => {})
jest.mock("@/lib/sync/companion-sync", () => ({
  runSyncDown: (options: unknown) => mockSync(options),
}))
const mockRead = jest.fn(async (_command: string, _args: unknown) => ({ trusted: true }))
jest.mock("@/lib/tauri", () => ({
  transport: { call: (command: string, args: unknown) => mockRead(command, args) },
}))
let mockTarget = "host-a"
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  ...jest.requireActual("@/lib/runtime/runtime-target-context"),
  getRuntimeTargetScopeKey: () => mockTarget,
}))
import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import { InteractiveApprovalRequiredError } from "@/lib/tauri/interactive-approval"

import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import {
  __resetHostApprovalForTests,
  answerHostApproval,
  subscribeHostApproval,
} from "./host-approval-prompt"
import { PluginInstallCancelledError } from "./install-cancellation"
import {
  __resetPairedHostPackagesForTests,
  installGithubPluginOnHost,
  PairedHostPackageError,
  pairedHostRuntimeProfile,
  pluginPackageRoute,
  readFrontendTrustOnHost,
  setFrontendTrustOnHost,
  uninstallPluginOnHost,
} from "./paired-host-packages"

const COMMIT = "a".repeat(40)

function paired(over: Partial<RuntimeSnapshot> = {}, host: object = {}): RuntimeSnapshot {
  return {
    target: { id: "h", kind: "companion", platform: "web" } as never,
    vaultState: "unlocked",
    connectionState: "online",
    host: {
      compatible: true,
      platform: "headless",
      operations: [
        "plugin_install_from_github",
        "plugin_uninstall",
        "plugin_frontend_trust_get",
        "plugin_frontend_trust_set",
        "host_admin_lease_issue",
      ],
      grants: ["host.admin"],
      ...host,
    },
    ...over,
  }
}

const reviewed = {
  manifest: { id: "demo", version: "2.0.0" },
  ref: { owner: "acme", repo: "store", ref: COMMIT, subdir: "plugins/demo" },
  generatedFiles: {},
}

beforeEach(() => {
  jest.clearAllMocks()
  mockTauri.mockReturnValue(false)
  mockMirrored.mockReturnValue(true)
  mockLeased = false
  mockTarget = "host-a"
  mockAuthorize.mockImplementation(async () => {})
  mockCall.mockImplementation(async () => ({ manifest: { id: "demo", version: "2.0.0" } }))
  __resetPairedHostPackagesForTests()
  __resetHostApprovalForTests()
  setRuntimeSnapshot(paired())
})
afterAll(() => __resetRuntimeSnapshotForTesting())

describe("pluginPackageRoute", () => {
  it("is this process in the desktop app, whatever it is paired to", () => {
    mockTauri.mockReturnValue(true)
    expect(pluginPackageRoute("install")).toEqual({ kind: "local" })
  })

  it("is the paired Host once it offers the change", () => {
    expect(pluginPackageRoute("install")).toEqual({ kind: "host" })
    expect(pluginPackageRoute("uninstall")).toEqual({ kind: "host" })
  })

  it.each<[string, RuntimeSnapshot, string]>([
    ["no pairing", paired({ target: { id: "s", kind: "standalone" } as never }), "noHost"],
    ["no target at all", paired({ target: null }), "noHost"],
    ["a dropped connection", paired({ connectionState: "offline" }), "hostOffline"],
    [
      "no manifest yet",
      { ...paired({ connectionState: "connecting" }), host: undefined },
      "hostOffline",
    ],
    ["a locked credential store", paired({ vaultState: "locked" }), "hostOffline"],
    ["an older Host", paired({}, { operations: ["host_admin_lease_issue"] }), "hostTooOld"],
    ["another contract version", paired({}, { compatible: false }), "hostTooOld"],
    ["a device that may not administer it", paired({}, { grants: ["agent.run"] }), "notAllowed"],
  ])("says why nobody can: %s", (_case, snapshot, reason) => {
    expect(pluginPackageRoute("install", snapshot)).toEqual({ kind: "blocked", reason })
  })

  it("never takes a plain web page for a Host", () => {
    mockMirrored.mockReturnValue(false)
    expect(pluginPackageRoute("install", paired({ target: null }))).toEqual({
      kind: "blocked",
      reason: "noHost",
    })
  })
})

it("judges plugins against the Host's own runtime", () => {
  expect(pairedHostRuntimeProfile(paired())).toBe("headless")
  expect(pairedHostRuntimeProfile(paired({}, { platform: "tauri" }))).toBe("tauri")
  // An older Host does not say; those were judged as a desktop.
  expect(pairedHostRuntimeProfile(paired({}, { platform: undefined }))).toBe("tauri")
})

describe("installGithubPluginOnHost", () => {
  it("reports an accepted package without pulling rows or issuing cancellation on another Host", async () => {
    const controller = new AbortController()
    mockCall.mockImplementationOnce(async () => {
      await runRuntimeTargetTransition(async () => {
        mockTarget = "host-b"
      })
      controller.abort()
      return { manifest: { id: "demo", version: "2.0.0" } }
    })
    await expect(
      installGithubPluginOnHost(reviewed, { signal: controller.signal })
    ).resolves.toEqual({
      pluginId: "demo",
      version: "2.0.0",
    })
    expect(mockCall).toHaveBeenCalledTimes(1)
    expect(mockSync).not.toHaveBeenCalled()
  })
  it("asks for exactly the reviewed commit under a lease, then reads the rows back", async () => {
    await expect(installGithubPluginOnHost(reviewed)).resolves.toEqual({
      pluginId: "demo",
      version: "2.0.0",
    })
    expect(mockScopes).toHaveBeenCalledWith(["plugin_install_from_github"])
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledWith("plugin_install_from_github", {
      repo: "acme/store",
      gitRef: COMMIT,
      subdir: "plugins/demo",
      execution: { id: expect.any(String) },
    })
    expect(mockSync).toHaveBeenCalledWith({ only: ["plugins"] })
  })

  it("sends the files made for a converted plugin", async () => {
    await installGithubPluginOnHost({ ...reviewed, generatedFiles: { "plugin.json": "{}" } })
    expect(mockCall.mock.calls[0][1]).toMatchObject({ generatedFiles: { "plugin.json": "{}" } })
  })

  it("passes on that the user trusts the plugin, and only then", async () => {
    await installGithubPluginOnHost(reviewed, { trustFrontend: true })
    await installGithubPluginOnHost(reviewed)
    expect(mockCall.mock.calls[0][1]).toMatchObject({ trustFrontend: true })
    expect(mockCall.mock.calls[1][1]).not.toHaveProperty("trustFrontend")
  })

  it("reuses one approval for a batch, and asks anew for another Host", async () => {
    await installGithubPluginOnHost(reviewed)
    await installGithubPluginOnHost(reviewed)
    expect(mockScopes).toHaveBeenCalledTimes(1)
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    mockTarget = "host-b"
    await installGithubPluginOnHost(reviewed)
    expect(mockScopes).toHaveBeenCalledTimes(2)
  })

  it("asks once for changes that need approval at the same time", async () => {
    await Promise.all([installGithubPluginOnHost(reviewed), installGithubPluginOnHost(reviewed)])
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it("waits for a person to approve the code, then installs", async () => {
    mockAuthorize.mockRejectedValueOnce(new HostConsentRequiredError("wait", "K7QX"))
    const codes: Array<string | null> = []
    subscribeHostApproval((question) => {
      if (!question) return
      codes.push(question.code)
      queueMicrotask(() => answerHostApproval("retry"))
    })
    await installGithubPluginOnHost(reviewed)
    expect(codes).toEqual(["K7QX"])
    expect(mockAuthorize).toHaveBeenCalledTimes(2)
    expect(mockCall).toHaveBeenCalledTimes(1)
  })

  it("sends nothing when the approval is called off", async () => {
    mockAuthorize.mockRejectedValue(new HostConsentRequiredError("wait", "K7QX"))
    subscribeHostApproval((question) => question && answerHostApproval("cancel"))
    await expect(installGithubPluginOnHost(reviewed)).rejects.toBeInstanceOf(
      PluginInstallCancelledError
    )
    expect(mockCall).not.toHaveBeenCalled()
  })

  it("passes the Host's own words on when no dialog can show the code", async () => {
    mockAuthorize.mockRejectedValue(new HostConsentRequiredError("approve (code K7QX)", "K7QX"))
    await expect(installGithubPluginOnHost(reviewed)).rejects.toThrow("approve (code K7QX)")
  })

  it("cancels by the id it named, and reports the Host's cancelled answer as cancelled", async () => {
    const controller = new AbortController()
    let fail: (error: Error) => void = () => {}
    mockCall.mockImplementation((_command, args) => {
      const execution = args.execution as { id: string; cancel?: boolean }
      if (execution.cancel) {
        fail(Object.assign(new Error("cancelled"), { code: "plugin_change_cancelled" }))
        return Promise.resolve(null)
      }
      return new Promise((_resolve, reject) => {
        fail = reject
      })
    })
    const install = installGithubPluginOnHost(reviewed, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await expect(install).rejects.toBeInstanceOf(PluginInstallCancelledError)
    const [start, stop] = mockCall.mock.calls.map(([, args]) => args.execution as { id: string })
    expect(stop).toEqual({ id: start.id, cancel: true })
  })

  it("refuses a Host that installed something else, and still reads the rows back", async () => {
    mockCall.mockResolvedValue({ manifest: { id: "other", version: "1.0.0" } })
    await expect(installGithubPluginOnHost(reviewed)).rejects.toThrow('installed "other"')
    expect(mockSync).toHaveBeenCalled()
  })

  it("does not call a Host that cannot take it", async () => {
    setRuntimeSnapshot(paired({ connectionState: "offline" }))
    await expect(installGithubPluginOnHost(reviewed)).rejects.toEqual(
      new PairedHostPackageError("hostOffline")
    )
    expect(mockAuthorize).not.toHaveBeenCalled()
  })

  it("reports an applied install even when the rows cannot be read back", async () => {
    mockSync.mockRejectedValueOnce(new Error("offline"))
    await expect(installGithubPluginOnHost(reviewed)).resolves.toMatchObject({ pluginId: "demo" })
  })
})

describe("uninstallPluginOnHost", () => {
  it("does not repeat an uninstall on the Host reached during approval", async () => {
    mockAuthorize.mockImplementationOnce(async () => {
      await runRuntimeTargetTransition(async () => {
        mockTarget = "host-b"
      })
    })
    await expect(uninstallPluginOnHost("demo", true)).rejects.toBeInstanceOf(
      PluginInstallCancelledError
    )
    expect(mockCall).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it("does not reopen a rejected approval after leaving and returning to the same Host", async () => {
    mockLeased = true
    mockCall.mockImplementationOnce(async () => {
      await runRuntimeTargetTransition(async () => {})
      throw Object.assign(new InteractiveApprovalRequiredError(), {
        code: "approval_target_changed",
      })
    })
    await expect(uninstallPluginOnHost("demo", true)).rejects.toBeInstanceOf(
      PluginInstallCancelledError
    )
    expect(mockAuthorize).not.toHaveBeenCalled()
    expect(mockCall).toHaveBeenCalledTimes(1)
    expect(mockSync).not.toHaveBeenCalled()
  })

  it("can refresh an expired approval on an unchanged Host", async () => {
    mockLeased = true
    mockCall.mockRejectedValueOnce(
      Object.assign(new InteractiveApprovalRequiredError(), { code: "approval_target_changed" })
    )
    await uninstallPluginOnHost("demo", false)
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledTimes(2)
  })

  it("keeps what the plugin stored unless asked to delete it", async () => {
    await uninstallPluginOnHost("demo", false)
    await uninstallPluginOnHost("demo", true)
    expect(mockCall.mock.calls).toEqual([
      ["plugin_uninstall", { pluginId: "demo" }],
      ["plugin_uninstall", { pluginId: "demo", purgeData: true }],
    ])
    expect(mockSync).toHaveBeenCalledTimes(2)
  })

  it("passes a refusal on without asking twice", async () => {
    mockCall.mockRejectedValue(Object.assign(new Error("required by b"), { code: "internal" }))
    await expect(uninstallPluginOnHost("demo", false)).rejects.toThrow("required by b")
    expect(mockCall).toHaveBeenCalledTimes(1)
  })
})

describe("trusting a plugin on the Host", () => {
  it("reads what the Host holds without asking for an approval", async () => {
    await expect(readFrontendTrustOnHost("placed")).resolves.toBe(true)
    expect(mockRead).toHaveBeenCalledWith("plugin_frontend_trust_get", { pluginId: "placed" })
    expect(mockAuthorize).not.toHaveBeenCalled()
  })

  it("changes it with an approval of its own, then reads the rows again", async () => {
    mockCall.mockResolvedValue({ trusted: true })
    await expect(setFrontendTrustOnHost("placed", true)).resolves.toBe(true)
    expect(mockScopes).toHaveBeenCalledWith(["plugin_frontend_trust_set"])
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    expect(mockCall).toHaveBeenCalledWith("plugin_frontend_trust_set", {
      pluginId: "placed",
      trusted: true,
    })
    expect(mockSync).toHaveBeenCalledWith({ only: ["plugins"] })
  })

  it("is refused before it is sent to a Host that cannot do it", async () => {
    setRuntimeSnapshot(paired({}, { operations: ["plugin_uninstall", "host_admin_lease_issue"] }))
    await expect(setFrontendTrustOnHost("placed", true)).rejects.toMatchObject({
      reason: "hostTooOld",
    })
    expect(mockCall).not.toHaveBeenCalled()
  })
})
