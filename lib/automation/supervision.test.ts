import type { AuditEntry } from "@/lib/automation/client"

const settingsGet = jest.fn()
const killSwitchEngaged = jest.fn()
const auditSnapshot = jest.fn()
const killSwitch = jest.fn()

jest.mock("@/lib/automation/client", () => ({
  desktop: {
    settingsGet: (...a: unknown[]) => settingsGet(...a),
    killSwitchEngaged: (...a: unknown[]) => killSwitchEngaged(...a),
    auditSnapshot: (...a: unknown[]) => auditSnapshot(...a),
    killSwitch: (...a: unknown[]) => killSwitch(...a),
  },
}))

import {
  countDecisions,
  haltAutomation,
  readAutomationEngine,
  readAutomationHistory,
} from "./supervision"

const entry = (over: Partial<AuditEntry> & { id: string; ts: number }): AuditEntry => ({
  surface: "computerUse",
  pluginId: null,
  command: "desktop_perform_action",
  processName: null,
  windowTitle: null,
  decision: "allow",
  reason: null,
  durationMs: 4,
  error: null,
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  settingsGet.mockResolvedValue({ enabled: true, defaultTier: "whitelist" })
  killSwitchEngaged.mockResolvedValue(false)
  auditSnapshot.mockResolvedValue([])
  killSwitch.mockResolvedValue(undefined)
})

describe("countDecisions", () => {
  it("counts each decision and the total", () => {
    expect(
      countDecisions([
        entry({ id: "a", ts: 1 }),
        entry({ id: "b", ts: 2, decision: "deny" }),
        entry({ id: "c", ts: 3, decision: "consent" }),
        entry({ id: "d", ts: 4 }),
      ])
    ).toEqual({ total: 4, allow: 2, deny: 1, consent: 1 })
  })

  it("reports zeroes for an empty ring", () => {
    expect(countDecisions([])).toEqual({ total: 0, allow: 0, deny: 0, consent: 0 })
  })
})

describe("readAutomationEngine", () => {
  it("reports the engine's state without touching the history", async () => {
    settingsGet.mockResolvedValue({ enabled: false, defaultTier: "perCall" })
    killSwitchEngaged.mockResolvedValue(true)
    await expect(readAutomationEngine()).resolves.toEqual({
      enabled: false,
      killSwitchEngaged: true,
      defaultTier: "perCall",
    })
    expect(auditSnapshot).not.toHaveBeenCalled()
  })

  it("does not swallow a host that refuses the read", async () => {
    killSwitchEngaged.mockRejectedValue(new Error("remote_control_forbidden"))
    await expect(readAutomationEngine()).rejects.toThrow("remote_control_forbidden")
  })
})

describe("readAutomationHistory", () => {
  /** The host ring is oldest-first. A supervisor wants the latest decision first. */
  it("turns the ring newest-first", async () => {
    auditSnapshot.mockResolvedValue([
      entry({ id: "old", ts: 100 }),
      entry({ id: "mid", ts: 200 }),
      entry({ id: "new", ts: 300 }),
    ])
    const { entries } = await readAutomationHistory(10)
    expect(entries.map((r) => r.id)).toEqual(["new", "mid", "old"])
  })

  it("asks for a bounded history, and counts what it shows", async () => {
    auditSnapshot.mockResolvedValue([
      entry({ id: "a", ts: 1 }),
      entry({ id: "b", ts: 2, decision: "deny" }),
    ])
    const { counts } = await readAutomationHistory(5)
    expect(auditSnapshot).toHaveBeenCalledWith(5)
    expect(counts).toEqual({ total: 2, allow: 1, deny: 1, consent: 0 })
  })
})

describe("haltAutomation", () => {
  it("engages the host kill switch", async () => {
    await expect(haltAutomation()).resolves.toBeUndefined()
    expect(killSwitch).toHaveBeenCalledTimes(1)
  })

  it("passes on that the stop will not outlast a restart", async () => {
    killSwitch.mockResolvedValue({ epoch: 1, saveError: "disk full" })
    await expect(haltAutomation()).resolves.toBe("disk full")
  })

  it("surfaces a refusal rather than reporting a halt that did not happen", async () => {
    killSwitch.mockRejectedValue(new Error("remote_control_forbidden"))
    await expect(haltAutomation()).rejects.toThrow("remote_control_forbidden")
  })
})
