import {
  isHostingHere,
  resolveHostingCoverage,
  resolveHostingReadiness,
  resolveHostingState,
} from "./hosting"

describe("resolveHostingState", () => {
  it("is hosting only with host mode on, the capability, and no remote routing", () => {
    expect(resolveHostingState({ hostMode: true, hasAlwaysOn: true, remoteActive: false })).toBe(
      "hosting"
    )
    expect(isHostingHere({ hostMode: true, hasAlwaysOn: true, remoteActive: false })).toBe(true)
  })

  it("stands by while the desktop drives another host", () => {
    // The static capability still holds here; reading it alone would call
    // this desktop a host while another machine does the work.
    expect(resolveHostingState({ hostMode: true, hasAlwaysOn: true, remoteActive: true })).toBe(
      "standing-by"
    )
    expect(isHostingHere({ hostMode: true, hasAlwaysOn: true, remoteActive: true })).toBe(false)
  })

  it("is off without host mode, whatever the routing", () => {
    for (const remoteActive of [false, true]) {
      expect(resolveHostingState({ hostMode: false, hasAlwaysOn: true, remoteActive })).toBe("off")
    }
  })

  it("is unsupported on a shell without long-lived runners", () => {
    expect(resolveHostingState({ hostMode: true, hasAlwaysOn: false, remoteActive: false })).toBe(
      "unsupported"
    )
    expect(isHostingHere({ hostMode: true, hasAlwaysOn: false, remoteActive: false })).toBe(false)
  })
})

describe("resolveHostingReadiness", () => {
  it("blocks hosting when the local account is locked (#9)", () => {
    expect(
      resolveHostingReadiness({
        hostMode: true,
        hasAlwaysOn: true,
        remoteActive: false,
        accountLocked: true,
        executionReady: false,
      })
    ).toEqual({
      state: "hosting",
      effectiveStatus: "hosting-blocked",
      blockers: [{ kind: "account-locked" }],
    })
  })

  it("blocks hosting when the background execution plane is not initialized (#9)", () => {
    expect(
      resolveHostingReadiness({
        hostMode: true,
        hasAlwaysOn: true,
        remoteActive: false,
        accountLocked: false,
        executionReady: false,
      })
    ).toEqual({
      state: "hosting",
      effectiveStatus: "hosting-blocked",
      blockers: [{ kind: "execution-not-ready" }],
    })
  })

  it("degrades hosting when OS sleep prevention failed or recovery safe mode is active (#9, #10)", () => {
    expect(
      resolveHostingReadiness({
        hostMode: true,
        hasAlwaysOn: true,
        remoteActive: false,
        accountLocked: false,
        executionReady: true,
        recoverySafeMode: true,
        wakeAssertionActive: false,
        wakeAssertionError: "systemd-inhibit failed: Access denied",
      })
    ).toEqual({
      state: "hosting",
      effectiveStatus: "hosting-degraded",
      blockers: [
        { kind: "recovery-safe-mode" },
        {
          kind: "wake-assertion-unavailable",
          detail: "systemd-inhibit failed: Access denied",
        },
      ],
    })
  })

  it("is starting, not hosting, until the scheduler reports in", () => {
    const input = { hostMode: true, hasAlwaysOn: true, remoteActive: false }
    expect(resolveHostingReadiness(input).effectiveStatus).toBe("hosting-starting")
    expect(resolveHostingReadiness({ ...input, wakeAssertionActive: false })).toMatchObject({
      effectiveStatus: "hosting-starting",
      blockers: [{ kind: "wake-assertion-unavailable" }],
    })
    expect(resolveHostingReadiness({ ...input, accountLocked: true }).effectiveStatus).toBe(
      "hosting-blocked"
    )
    expect(resolveHostingReadiness({ ...input, hostMode: false }).effectiveStatus).toBe("off")
  })

  it("reports healthy hosting when unlocked, ready, and awake", () => {
    expect(
      resolveHostingReadiness({
        hostMode: true,
        hasAlwaysOn: true,
        remoteActive: false,
        accountLocked: false,
        executionReady: true,
        recoverySafeMode: false,
        wakeAssertionActive: true,
        wakeAssertionError: null,
      })
    ).toEqual({
      state: "hosting",
      effectiveStatus: "hosting",
      blockers: [],
    })
  })

  it("emits no blockers when not locally hosting", () => {
    expect(
      resolveHostingReadiness({
        hostMode: false,
        hasAlwaysOn: true,
        remoteActive: false,
        accountLocked: true,
        wakeAssertionActive: false,
      })
    ).toEqual({
      state: "off",
      effectiveStatus: "off",
      blockers: [],
    })
  })
})

describe("resolveHostingCoverage", () => {
  const running = (coverage: ReturnType<typeof resolveHostingCoverage>) =>
    coverage.situations.filter((row) => row.keepsRunning).map((row) => row.situation)

  it("runs through idle, lock and a closed window, but not sleep, quit or sign-out", () => {
    const coverage = resolveHostingCoverage({
      effectiveStatus: "hosting",
      blockers: [],
      closesToTray: true,
    })
    expect(coverage.executor).toBe("this-computer")
    expect(running(coverage)).toEqual(["idle", "screen-locked", "window-closed"])
    expect(coverage.situations).toHaveLength(6)
  })

  it("does not promise to stay awake without the keep-awake assertion", () => {
    expect(
      running(
        resolveHostingCoverage({
          effectiveStatus: "hosting-degraded",
          blockers: [{ kind: "wake-assertion-unavailable" }],
          closesToTray: true,
        })
      )
    ).toEqual(["window-closed"])
    expect(
      running(
        resolveHostingCoverage({
          effectiveStatus: "hosting-degraded",
          blockers: [{ kind: "recovery-safe-mode" }],
          closesToTray: true,
        })
      )
    ).toEqual(["idle", "screen-locked", "window-closed"])
  })

  it("runs only while the app is open and awake with host mode off", () => {
    expect(
      running(resolveHostingCoverage({ effectiveStatus: "off", blockers: [], closesToTray: false }))
    ).toEqual([])
  })

  it.each([
    ["standing-by", "remote-host"],
    ["hosting-blocked", "nobody"],
    ["hosting-starting", "nobody"],
    ["unsupported", "nobody"],
  ] as const)(
    "names the executor when this computer is not it: %s",
    (effectiveStatus, executor) => {
      expect(resolveHostingCoverage({ effectiveStatus, blockers: [], closesToTray: true })).toEqual(
        {
          executor,
          situations: [],
        }
      )
    }
  )
})
