/**
 * @jest-environment jsdom
 */

import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import {
  __resetNotificationSoundForTesting,
  CHIME_COOLDOWN_MS,
  playNotificationChime,
  previewNotificationSound,
  resolveSoundCueNotes,
  shouldPlayNotificationSound,
} from "./sound"

function installFakeAudioContext(initialState: AudioContextState = "running") {
  const created: Array<{
    state: AudioContextState
    currentTime: number
    resume: jest.Mock
    oscillators: Array<{
      type: OscillatorType
      freqCalls: Array<[number, number]>
      startCalls: number[]
      stopCalls: number[]
      gainRamps: Array<[number, number]>
      oscDisconnect: jest.Mock
      gainDisconnect: jest.Mock
      onended: (() => void) | null
    }>
  }> = []

  class FakeAudioContext {
    state: AudioContextState = initialState
    currentTime = 1
    destination = {}
    resume = jest.fn(() => {
      this.state = "running"
      return Promise.resolve()
    })
    oscillators: (typeof created)[number]["oscillators"] = []

    constructor() {
      created.push(this)
    }

    createOscillator() {
      const entry = {
        type: "sine" as OscillatorType,
        freqCalls: [] as Array<[number, number]>,
        startCalls: [] as number[],
        stopCalls: [] as number[],
        gainRamps: [] as Array<[number, number]>,
        oscDisconnect: jest.fn(),
        gainDisconnect: jest.fn(),
        onended: null as (() => void) | null,
      }
      this.oscillators.push(entry)
      return {
        get type() {
          return entry.type
        },
        set type(v: OscillatorType) {
          entry.type = v
        },
        get onended() {
          return entry.onended
        },
        set onended(fn: (() => void) | null) {
          entry.onended = fn
        },
        frequency: {
          value: 0,
          setValueAtTime: (freq: number, at: number) => entry.freqCalls.push([freq, at]),
        },
        connect: () => ({}),
        disconnect: entry.oscDisconnect,
        start: (at = 0) => entry.startCalls.push(at),
        stop: (at = 0) => entry.stopCalls.push(at),
      }
    }

    createGain() {
      const entry = this.oscillators[this.oscillators.length - 1]
      return {
        gain: {
          value: 0,
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: (v: number, at: number) => entry?.gainRamps.push([v, at]),
        },
        connect: () => ({}),
        disconnect: entry?.gainDisconnect ?? jest.fn(),
      }
    }
  }

  Object.defineProperty(window, "AudioContext", {
    configurable: true,
    writable: true,
    value: FakeAudioContext,
  })
  return { created }
}

beforeEach(() => {
  __resetNotificationSoundForTesting()
})

describe("shouldPlayNotificationSound", () => {
  it("blocks silent and badge presentations even when soundMode is all and level is critical", () => {
    expect(
      shouldPlayNotificationSound(
        { level: "critical", directed: true, presentation: "silent" },
        { soundMode: "all" }
      )
    ).toEqual({ play: false, reason: "presentation" })

    expect(
      shouldPlayNotificationSound(
        { level: "critical", directed: true, presentation: "badge" },
        { soundMode: "all" }
      )
    ).toEqual({ play: false, reason: "presentation" })
  })

  it("blocks sound while live voice focus is active", () => {
    expect(
      shouldPlayNotificationSound(
        { level: "error", directed: true },
        { soundMode: "all" },
        { liveVoiceActive: true }
      )
    ).toEqual({ play: false, reason: "live-voice" })
  })

  it("blocks everything when soundMode is off or legacy sound is false", () => {
    expect(
      shouldPlayNotificationSound({ level: "critical", directed: true }, { soundMode: "off" })
    ).toEqual({ play: false, reason: "muted" })

    expect(
      shouldPlayNotificationSound({ level: "error", directed: true }, { sound: false })
    ).toEqual({ play: false, reason: "muted" })
  })

  it("in directed mode (default), silences ambient info/success/warning and plays for directed or error/critical", () => {
    // Ambient notices stay quiet
    expect(shouldPlayNotificationSound({ level: "info", directed: false }, undefined)).toEqual({
      play: false,
      reason: "not-directed",
    })
    expect(shouldPlayNotificationSound({ level: "success", directed: false }, undefined)).toEqual({
      play: false,
      reason: "not-directed",
    })
    expect(shouldPlayNotificationSound({ level: "warning", directed: false }, undefined)).toEqual({
      play: false,
      reason: "not-directed",
    })

    // Directed approvals, errors, and criticals play
    expect(shouldPlayNotificationSound({ level: "warning", directed: true }, undefined)).toEqual({
      play: true,
      reason: "allowed",
    })
    expect(shouldPlayNotificationSound({ level: "error", directed: false }, undefined)).toEqual({
      play: true,
      reason: "allowed",
    })
    expect(shouldPlayNotificationSound({ level: "critical", directed: false }, undefined)).toEqual({
      play: true,
      reason: "allowed",
    })
  })

  it("in all mode, allows ambient info/success/warning notifications", () => {
    expect(
      shouldPlayNotificationSound({ level: "info", directed: false }, { soundMode: "all" })
    ).toEqual({ play: true, reason: "allowed" })
  })

  it("enforces burst cooldown when now and lastPlayedAt are within the window", () => {
    expect(
      shouldPlayNotificationSound(
        { level: "error", directed: true },
        { soundMode: "directed" },
        { now: 5_000, lastPlayedAt: 4_000, cooldownMs: CHIME_COOLDOWN_MS }
      )
    ).toEqual({ play: false, reason: "cooldown" })

    expect(
      shouldPlayNotificationSound(
        { level: "error", directed: true },
        { soundMode: "directed" },
        { now: 5_500, lastPlayedAt: 4_000, cooldownMs: CHIME_COOLDOWN_MS }
      )
    ).toEqual({ play: true, reason: "allowed" })
  })

  it("handles clock skew (now < lastPlayedAt) and t = 0 cleanly without wedging chimes", () => {
    expect(
      shouldPlayNotificationSound(
        { level: "error", directed: true },
        { soundMode: "directed" },
        { now: 2_000, lastPlayedAt: 5_000, cooldownMs: CHIME_COOLDOWN_MS }
      )
    ).toEqual({ play: true, reason: "allowed" })

    expect(
      shouldPlayNotificationSound(
        { level: "error", directed: true },
        { soundMode: "directed" },
        { now: 500, lastPlayedAt: 0, cooldownMs: CHIME_COOLDOWN_MS }
      )
    ).toEqual({ play: false, reason: "cooldown" })
  })
})

describe("resolveSoundCueNotes", () => {
  it("returns distinct envelopes for soft-dual, subtle-ping, and all 5 semantic levels", () => {
    expect(resolveSoundCueNotes("soft-dual", "warning")).toHaveLength(2)
    expect(resolveSoundCueNotes("subtle-ping", "warning")).toHaveLength(1)
    expect(resolveSoundCueNotes("semantic", "info")).toHaveLength(1)
    expect(resolveSoundCueNotes("semantic", "success")).toHaveLength(1)
    expect(resolveSoundCueNotes("semantic", "warning")).toHaveLength(2)
    expect(resolveSoundCueNotes("semantic", "warning")[0]?.type).toBe("sine")
    expect(resolveSoundCueNotes("semantic", "error")[0]?.type).toBe("triangle")
    expect(resolveSoundCueNotes("semantic", "critical")[0]?.type).toBe("triangle")
  })
})

describe("playNotificationChime & previewNotificationSound", () => {
  it("reuses a single AudioContext, schedules ramped envelopes, and coalesces rapid bursts", () => {
    const { created } = installFakeAudioContext()

    const first = playNotificationChime(
      { level: "warning", directed: true },
      { soundMode: "directed", soundTone: "soft-dual" },
      { now: 10_000 }
    )
    expect(first).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0].oscillators).toHaveLength(2)
    expect(created[0].oscillators[0].gainRamps).toHaveLength(2)

    // Within cooldown window → suppressed, no extra oscillators
    const second = playNotificationChime(
      { level: "error", directed: true },
      { soundMode: "directed", soundTone: "soft-dual" },
      { now: 10_400 }
    )
    expect(second).toBe(false)
    expect(created[0].oscillators).toHaveLength(2)

    // After cooldown → plays again reusing the exact same AudioContext
    const third = playNotificationChime(
      { level: "error", directed: true },
      { soundMode: "directed", soundTone: "subtle-ping" },
      { now: 12_000 }
    )
    expect(third).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0].oscillators).toHaveLength(3)
  })

  it("stays silent while live voice focus is held and resumes once released", () => {
    installFakeAudioContext()
    const release = acquireLiveVoiceFocus("sound-test")
    try {
      expect(
        playNotificationChime({ level: "critical", directed: true }, { soundMode: "all" })
      ).toBe(false)
      expect(previewNotificationSound("soft-dual")).toBe(false)
    } finally {
      release()
    }
    expect(previewNotificationSound("soft-dual")).toBe(true)
  })

  it("previewNotificationSound bypasses cooldown so users can click Preview repeatedly", () => {
    const { created } = installFakeAudioContext()
    expect(previewNotificationSound("subtle-ping")).toBe(true)
    expect(previewNotificationSound("subtle-ping")).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0].oscillators).toHaveLength(2)
  })

  it("does not queue oscillators at t=0 when AudioContext is suspended and does not burn cooldown", () => {
    const { created } = installFakeAudioContext("suspended")
    created[0]?.resume.mockImplementation(() => Promise.resolve()) // stays suspended

    // Construct suspended context on first attempt — stays suspended because we override resume below
    const origCtor = window.AudioContext
    class SuspendedContext extends origCtor {
      constructor() {
        super()
        this.resume = jest.fn(() => Promise.resolve())
      }
    }
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: SuspendedContext,
    })

    const blocked = playNotificationChime(
      { level: "error", directed: true },
      { soundMode: "directed" },
      { now: 10_000 }
    )
    expect(blocked).toBe(false)
    expect(created).toHaveLength(1)
    expect(created[0].resume).toHaveBeenCalledTimes(1)
    expect(created[0].oscillators).toHaveLength(0)

    // Once context unlocks, the very next notification plays immediately (cooldown not burned)
    created[0].state = "running"
    const played = playNotificationChime(
      { level: "error", directed: true },
      { soundMode: "directed" },
      { now: 10_100 }
    )
    expect(played).toBe(true)
    expect(created[0].oscillators).toHaveLength(2)
  })

  it("recreates AudioContext if previously closed and disconnects nodes onended", () => {
    const { created } = installFakeAudioContext("running")
    expect(
      playNotificationChime(
        { level: "error", directed: true },
        { soundMode: "directed", soundTone: "subtle-ping" },
        { now: 10_000 }
      )
    ).toBe(true)
    const osc = created[0].oscillators[0]
    osc.onended?.()
    expect(osc.oscDisconnect).toHaveBeenCalledTimes(1)
    expect(osc.gainDisconnect).toHaveBeenCalledTimes(1)

    created[0].state = "closed"
    expect(
      playNotificationChime(
        { level: "error", directed: true },
        { soundMode: "directed", soundTone: "subtle-ping" },
        { now: 12_000 }
      )
    ).toBe(true)
    expect(created).toHaveLength(2)
  })

  it("previewNotificationSound resumes a suspended context and uses distinct error cue for semantic", async () => {
    const { created } = installFakeAudioContext("suspended")
    expect(previewNotificationSound("semantic")).toBe(true)
    await Promise.resolve()
    expect(created[0].resume).toHaveBeenCalledTimes(1)
    expect(created[0].oscillators).toHaveLength(2)
    expect(created[0].oscillators[0].type).toBe("triangle")
  })
})
