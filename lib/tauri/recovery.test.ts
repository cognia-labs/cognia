import {
  RECOVERY_BOOT_COMMAND,
  RECOVERY_STARTUP_APPLY_COMMAND,
  RECOVERY_STARTUP_BEGIN_COMMAND,
  RECOVERY_STARTUP_FINISH_COMMAND,
  RECOVERY_STARTUP_GET_COMMAND,
  RECOVERY_STARTUP_MARK_COMMAND,
  RECOVERY_STARTUP_RESET_COMMAND,
  applyStartupPolicy,
  beginStartupBoot,
  finishStartupBoot,
  getStartupStatus,
  markPluginActivation,
  resetStartupPolicy,
  RECOVERY_CHECKPOINT_COMMAND,
  RECOVERY_HEARTBEAT_COMMAND,
  RECOVERY_RETRY_COMMAND,
  RECOVERY_STATE_COMMAND,
  getRecoveryBoot,
  getRecoveryState,
  isSafeModeRuntimeAvailable,
  recordRecoveryCheckpoint,
  retryRecoverySubsystem,
  sendRecoveryHeartbeat,
  unlockSecretStore,
} from "./recovery"

jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn() }))

const { invoke } = jest.requireMock("@tauri-apps/api/core") as { invoke: jest.Mock }
const { isTauri } = jest.requireMock("@/lib/tauri") as { isTauri: jest.Mock }

const STATE = {
  schemaVersion: 1,
  buildId: "build-1",
  mode: "safe",
  unhealthyStarts: [1, 2],
  checkpoints: [],
  rendererReload: {},
  childRestarts: {},
  disabledSubsystems: [],
  rendererAlive: false,
  audit: [],
}

describe("recovery IPC client", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isTauri.mockReturnValue(true)
    jest.spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("reads the boot decision over the registered command", async () => {
    invoke.mockResolvedValue({ requiresSafeShell: true, mode: "safe", buildId: "b" })
    await expect(getRecoveryBoot()).resolves.toMatchObject({ requiresSafeShell: true })
    expect(invoke).toHaveBeenCalledWith(RECOVERY_BOOT_COMMAND, undefined)
  })

  it("carries the settled secret-store state on the boot answer", async () => {
    invoke.mockResolvedValue({
      requiresSafeShell: false,
      mode: "normal",
      buildId: "b",
      previousSessionUnhealthy: false,
      secretStore: "locked",
    })
    await expect(getRecoveryBoot()).resolves.toMatchObject({ secretStore: "locked" })
  })

  it("reads an older host's boot answer without a store state as unknown", async () => {
    invoke.mockResolvedValue({ requiresSafeShell: false, mode: "normal", buildId: "b" })
    await expect(getRecoveryBoot()).resolves.toMatchObject({ secretStore: "uninitialized" })
    invoke.mockResolvedValue({ requiresSafeShell: false, mode: "normal", secretStore: "bogus" })
    await expect(getRecoveryBoot()).resolves.toMatchObject({ secretStore: "uninitialized" })
  })

  it("unlocks the secret store through the sidecar-scoped retry action and rejects on failure", async () => {
    invoke.mockResolvedValueOnce(STATE)
    await expect(unlockSecretStore()).resolves.toEqual(STATE)
    expect(invoke).toHaveBeenCalledWith(RECOVERY_RETRY_COMMAND, {
      subsystem: "sidecar",
      action: "unlock-secret-store",
    })
    invoke.mockRejectedValueOnce("SECRET_STORE_LOCKED: User canceled")
    await expect(unlockSecretStore()).rejects.toBe("SECRET_STORE_LOCKED: User canceled")
    isTauri.mockReturnValue(false)
    await expect(unlockSecretStore()).resolves.toBeNull()
  })

  it("reads the full state over the registered command", async () => {
    invoke.mockResolvedValue(STATE)
    await expect(getRecoveryState()).resolves.toEqual(STATE)
    expect(invoke).toHaveBeenCalledWith(RECOVERY_STATE_COMMAND, undefined)
  })

  it("sends a checkpoint with its reason code", async () => {
    invoke.mockResolvedValue(STATE)
    await recordRecoveryCheckpoint("plugins", false, "plugins.probe_failed")
    expect(invoke).toHaveBeenCalledWith(RECOVERY_CHECKPOINT_COMMAND, {
      subsystem: "plugins",
      success: false,
      reasonCode: "plugins.probe_failed",
    })
  })

  it("sends an explicit null when a checkpoint has no reason code", async () => {
    invoke.mockResolvedValue(STATE)
    await recordRecoveryCheckpoint("database", true)
    expect(invoke).toHaveBeenCalledWith(RECOVERY_CHECKPOINT_COMMAND, {
      subsystem: "database",
      success: true,
      reasonCode: null,
    })
  })

  it("defaults the retry action to retry", async () => {
    invoke.mockResolvedValue(STATE)
    await retryRecoverySubsystem("sidecar")
    expect(invoke).toHaveBeenCalledWith(RECOVERY_RETRY_COMMAND, {
      subsystem: "sidecar",
      action: "retry",
    })
  })

  it("passes keep-disabled through", async () => {
    invoke.mockResolvedValue(STATE)
    await retryRecoverySubsystem("connectors", "keep-disabled")
    expect(invoke).toHaveBeenCalledWith(RECOVERY_RETRY_COMMAND, {
      subsystem: "connectors",
      action: "keep-disabled",
    })
  })

  it("sends heartbeats", async () => {
    invoke.mockResolvedValue(STATE)
    await sendRecoveryHeartbeat()
    expect(invoke).toHaveBeenCalledWith(RECOVERY_HEARTBEAT_COMMAND, undefined)
  })

  it("refuses an unknown subsystem without reaching IPC", async () => {
    await expect(recordRecoveryCheckpoint("renderer" as never, true)).resolves.toBeNull()
    await expect(retryRecoverySubsystem("renderer" as never)).resolves.toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("returns null off-desktop instead of throwing", async () => {
    isTauri.mockReturnValue(false)
    await expect(getRecoveryBoot()).resolves.toBeNull()
    await expect(getRecoveryState()).resolves.toBeNull()
    await expect(sendRecoveryHeartbeat()).resolves.toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("returns null when the controller is unreachable rather than blocking boot", async () => {
    invoke.mockRejectedValue(new Error("command not found"))
    await expect(getRecoveryState()).resolves.toBeNull()
    expect(console.warn).toHaveBeenCalled()
  })

  describe("safe-mode availability", () => {
    it("is false off-desktop", async () => {
      isTauri.mockReturnValue(false)
      await expect(isSafeModeRuntimeAvailable()).resolves.toBe(false)
    })

    it("is false when the controller does not answer", async () => {
      invoke.mockRejectedValue(new Error("no controller"))
      await expect(isSafeModeRuntimeAvailable()).resolves.toBe(false)
    })

    it("is true only when the controller answers", async () => {
      invoke.mockResolvedValue({
        requiresSafeShell: false,
        mode: "normal",
        buildId: "b",
        previousSessionUnhealthy: false,
      })
      await expect(isSafeModeRuntimeAvailable()).resolves.toBe(true)
    })
  })

  describe("startup policy", () => {
    const DECISION = {
      bootId: "boot-1",
      revision: 2,
      mode: "safe",
      skipUserPlugins: true,
      skipUserPluginsReason: "safeBoot",
      plugins: [],
      replaysHeld: true,
    }
    const MARK = {
      bootId: "boot-1",
      pluginId: "fault",
      phase: "started" as const,
      at: 1,
      version: "1.0.0",
    }

    it("claims the boot decision over the registered command", async () => {
      invoke.mockResolvedValue(DECISION)
      await expect(beginStartupBoot()).resolves.toEqual(DECISION)
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_BEGIN_COMMAND)
    })

    it("holds everything when the claim fails or answers an unknown shape", async () => {
      invoke.mockRejectedValueOnce(new Error("no controller"))
      await expect(beginStartupBoot()).resolves.toMatchObject({
        bootId: "",
        mode: "minimal",
        skipUserPlugins: true,
        replaysHeld: true,
      })
      invoke.mockResolvedValueOnce({ ...DECISION, mode: "recovery" })
      await expect(beginStartupBoot()).resolves.toMatchObject({ mode: "minimal" })
      expect(console.warn).toHaveBeenCalledTimes(2)
    })

    it("has no decision off-desktop, so nothing is held there", async () => {
      isTauri.mockReturnValue(false)
      await expect(beginStartupBoot()).resolves.toBeNull()
      await expect(getStartupStatus()).resolves.toBeNull()
      await expect(markPluginActivation(MARK)).resolves.toBeUndefined()
      await expect(applyStartupPolicy({ action: "enterSafeBoot" })).resolves.toBeNull()
      await expect(resetStartupPolicy()).resolves.toBeNull()
      expect(invoke).not.toHaveBeenCalled()
    })

    it("reads the status without claiming", async () => {
      invoke.mockResolvedValue({ decision: DECISION, path: "/p/startup-policy.json" })
      await expect(getStartupStatus()).resolves.toMatchObject({ path: "/p/startup-policy.json" })
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_GET_COMMAND, undefined)
    })

    it("files a mark and lets a failed write reach the caller", async () => {
      invoke.mockResolvedValueOnce(undefined)
      await markPluginActivation(MARK)
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_MARK_COMMAND, { mark: MARK })
      invoke.mockRejectedValueOnce("activation mark failed: disk full")
      await expect(markPluginActivation(MARK)).rejects.toBe("activation mark failed: disk full")
    })

    it("files nothing for a decision no boot claimed", async () => {
      await markPluginActivation({ ...MARK, bootId: "" })
      await expect(finishStartupBoot("")).resolves.toBeNull()
      expect(invoke).not.toHaveBeenCalled()
    })

    it("finishes a claimed boot", async () => {
      invoke.mockResolvedValue(true)
      await expect(finishStartupBoot("boot-1")).resolves.toBe(true)
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_FINISH_COMMAND, { bootId: "boot-1" })
    })

    it("applies a request with the revision the person saw and rejects a conflict", async () => {
      invoke.mockResolvedValueOnce({ revision: 3, plugins: {}, audit: [] })
      await expect(
        applyStartupPolicy({ action: "quarantine", pluginId: "fault", version: "1.0.0" }, 2)
      ).resolves.toMatchObject({ revision: 3 })
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_APPLY_COMMAND, {
        request: { action: "quarantine", pluginId: "fault", version: "1.0.0" },
        expectedRevision: 2,
      })
      invoke.mockRejectedValueOnce("revision conflict: expected 2, found 4")
      await expect(applyStartupPolicy({ action: "leaveSafeBoot" })).rejects.toBe(
        "revision conflict: expected 2, found 4"
      )
      expect(invoke).toHaveBeenLastCalledWith(RECOVERY_STARTUP_APPLY_COMMAND, {
        request: { action: "leaveSafeBoot" },
        expectedRevision: null,
      })
    })

    it("sets an untrusted policy aside", async () => {
      invoke.mockResolvedValue("/p/startup-policy.json.unreadable-1")
      await expect(resetStartupPolicy()).resolves.toBe("/p/startup-policy.json.unreadable-1")
      expect(invoke).toHaveBeenCalledWith(RECOVERY_STARTUP_RESET_COMMAND)
    })
  })
})
