import type { StartupDecision, StartupStatus } from "@cognia/logging/startup-policy"
import {
  BOOT_REPLAY_GATE_WIRED,
  SHELL_AUDIT_LIMIT,
  safeBootBannerModel,
  startupShellModel,
} from "./startup-actions"

const GATED = { replayGate: true }

const DECISION: StartupDecision = {
  bootId: "boot-1",
  revision: 4,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}

const status = (policy: Partial<NonNullable<StartupStatus["policy"]>> = {}): StartupStatus => ({
  decision: DECISION,
  policy: { revision: 4, plugins: {}, audit: [], ...policy },
  path: "/p/startup-policy.json",
})

const hold = (state: "skipOnce" | "pendingQuarantine" | "quarantined") => ({
  state,
  setAt: 1,
  entry: "automatic" as const,
  reasonCode: "recovery.suspect",
})

describe("startup shell model", () => {
  it("is absent off the desktop", () => {
    expect(startupShellModel(null)).toBeNull()
  })

  it("offers only the repair for a policy that cannot be trusted", () => {
    expect(
      startupShellModel(
        {
          decision: DECISION,
          unreadable: { kind: "parse", message: "bad" },
          path: "/p",
        },
        GATED
      )
    ).toEqual({ untrusted: true, safeBoot: false, replaysHeld: true, suspects: [], audit: [] })
  })

  it("lists suspects strongest first and leaves confirmed quarantines out", () => {
    const model = startupShellModel(
      status({
        plugins: {
          once: { hold: hold("skipOnce"), suspectAt: [1] },
          pending: { hold: hold("pendingQuarantine"), suspectAt: [1, 2] },
          kept: { hold: hold("quarantined"), suspectAt: [1, 2] },
          history: { suspectAt: [1] },
          operatorOnly: { hold: hold("quarantined") },
        },
      })
    )
    expect(model?.suspects.map((s) => s.pluginId)).toEqual(["pending", "once", "history"])
    expect(model?.suspects[0]).toEqual({
      pluginId: "pending",
      hold: "pendingQuarantine",
      suspicions: 2,
      version: undefined,
    })
  })

  it("says whether safe boot and held work are on, with the newest changes first", () => {
    const audit = Array.from({ length: SHELL_AUDIT_LIMIT + 3 }, (_, i) => ({
      at: i,
      entry: "cli" as const,
      change: { kind: "safeBootLeft" as const },
      revisionAfter: i,
    }))
    const model = startupShellModel(
      status({
        safeBoot: { reason: "restartBudget", enteredAt: 1, entry: "automatic" },
        replaysHeld: { since: 1, entry: "automatic" },
        audit,
      }),
      GATED
    )
    expect(model?.safeBoot).toBe(true)
    expect(model?.replaysHeld).toBe(true)
    expect(model?.audit).toHaveLength(SHELL_AUDIT_LIMIT)
    expect(model?.audit[0].at).toBe(SHELL_AUDIT_LIMIT + 2)
  })
})

describe("safe boot banner model", () => {
  const NOT_KEPT_OFF = { pluginsKeptOff: false }
  const safeDecision: StartupDecision = {
    ...DECISION,
    mode: "safe",
    skipUserPlugins: true,
    skipUserPluginsReason: "safeBoot",
    replaysHeld: true,
  }
  const inSafeBoot = (): StartupStatus => ({
    ...status({
      safeBoot: { reason: "operator", enteredAt: 1, entry: "shell" },
      replaysHeld: { since: 1, entry: "shell" },
    }),
    decision: safeDecision,
  })

  it("shows nothing when this start held no boot-wide skip", () => {
    expect(safeBootBannerModel(DECISION, status(), NOT_KEPT_OFF)).toBeNull()
    expect(safeBootBannerModel(null, inSafeBoot(), NOT_KEPT_OFF)).toBeNull()
  })

  it("explains safe boot and offers what the policy still holds", () => {
    expect(safeBootBannerModel(safeDecision, inSafeBoot(), NOT_KEPT_OFF, GATED)).toEqual({
      reason: "safeBoot",
      heldNextStart: true,
      replaysHeld: true,
      actions: ["leaveSafeBoot", "resumeTasks"],
    })
  })

  it("keeps this start's reason after safe boot was left, and says plugins come back", () => {
    // Left from the banner or the CLI: this start still skips them.
    expect(safeBootBannerModel(safeDecision, status(), NOT_KEPT_OFF)).toEqual({
      reason: "safeBoot",
      heldNextStart: false,
      replaysHeld: false,
      actions: [],
    })
  })

  it("offers to turn kept-off plugins back on", () => {
    const keptOff: StartupDecision = {
      ...DECISION,
      skipUserPlugins: true,
      skipUserPluginsReason: "keptOff",
    }
    expect(
      safeBootBannerModel(keptOff, { ...status(), decision: keptOff }, { pluginsKeptOff: true })
    ).toEqual({
      reason: "keptOff",
      heldNextStart: true,
      replaysHeld: false,
      actions: ["turnPluginsBackOn"],
    })
  })

  it("offers the repair when this start skipped because the policy is untrusted", () => {
    const decision: StartupDecision = {
      ...DECISION,
      mode: "minimal",
      skipUserPlugins: true,
      skipUserPluginsReason: "minimal",
      replaysHeld: true,
    }
    expect(
      safeBootBannerModel(
        decision,
        { decision, unreadable: { kind: "wrongOwner", fileUid: 0, expectedUid: 501 }, path: "/p" },
        NOT_KEPT_OFF,
        GATED
      )
    ).toEqual({
      reason: "minimal",
      heldNextStart: true,
      replaysHeld: true,
      actions: ["resetPolicy"],
    })
  })
})

describe("boot replays before the replay gate is wired (ledger X7)", () => {
  // Dormant on purpose: nothing waits on `replaysHeld` until S5. Neither
  // surface may say work is paused or offer to resume it before then.
  it("is not wired yet", () => {
    expect(BOOT_REPLAY_GATE_WIRED).toBe(false)
  })

  it("neither reports held replays nor offers to resume them", () => {
    const decision: StartupDecision = {
      ...DECISION,
      mode: "safe",
      skipUserPlugins: true,
      skipUserPluginsReason: "safeBoot",
      replaysHeld: true,
    }
    const held: StartupStatus = {
      decision,
      policy: {
        revision: 4,
        plugins: {},
        audit: [],
        safeBoot: { reason: "operator", enteredAt: 1, entry: "cli" },
        replaysHeld: { since: 1, entry: "cli" },
      },
      path: "/p",
    }
    expect(startupShellModel(held)?.replaysHeld).toBe(false)
    const banner = safeBootBannerModel(decision, held, { pluginsKeptOff: false })
    expect(banner?.replaysHeld).toBe(false)
    expect(banner?.actions).toEqual(["leaveSafeBoot"])
  })
})
