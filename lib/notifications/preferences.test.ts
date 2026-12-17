import {
  hasProjectPrefs,
  resolvePreferences,
  resolveProjectPref,
  resolveSoundMode,
  resolveSoundTone,
  resolveSourcePref,
  toggleQuickMuteSound,
  withSoundMode,
} from "./preferences"
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/types/notifications"

describe("resolvePreferences", () => {
  it("returns the defaults when nothing is stored", () => {
    expect(resolvePreferences()).toBe(DEFAULT_NOTIFICATION_PREFERENCES)
    expect(resolvePreferences(null)).toBe(DEFAULT_NOTIFICATION_PREFERENCES)
  })

  it("merges a shallow partial over the defaults", () => {
    const merged = resolvePreferences({ minOsLevel: "error", sound: false })
    expect(merged.minOsLevel).toBe("error")
    expect(merged.sound).toBe(false)
    expect(merged.minPushLevel).toBe(DEFAULT_NOTIFICATION_PREFERENCES.minPushLevel)
  })

  it("deep-merges quietHours and isolates perSource", () => {
    const merged = resolvePreferences({ quietHours: { enabled: true } as never })
    expect(merged.quietHours).toEqual({ enabled: true, start: "22:00", end: "08:00" })
    const stored = { perSource: { plugin: { enabled: false } } }
    const out = resolvePreferences(stored as never)
    expect(out.perSource.plugin).toEqual({ enabled: false })
    expect(out.perSource).not.toBe(stored.perSource)
  })

  it("keeps an explicit empty channel list", () => {
    expect(resolvePreferences({ globalDefaultChannels: [] }).globalDefaultChannels).toEqual([])
  })
})

describe("resolveSourcePref", () => {
  it("defaults to enabled with no overrides", () => {
    expect(resolveSourcePref(DEFAULT_NOTIFICATION_PREFERENCES, "scheduler")).toEqual({
      enabled: true,
    })
  })

  it("returns the stored override when present", () => {
    const prefs = resolvePreferences({ perSource: { plugin: { enabled: false } } } as never)
    expect(resolveSourcePref(prefs, "plugin")).toEqual({ enabled: false })
  })
})

describe("per-workspace preferences", () => {
  it("carries stored workspace overrides and answers lookups", () => {
    const prefs = resolvePreferences({ perProject: { w1: { enabled: false } } })
    expect(resolveProjectPref(prefs, "w1")).toEqual({ enabled: false })
    expect(resolveProjectPref(prefs, "w2")).toBeUndefined()
    expect(resolveProjectPref(prefs, undefined)).toBeUndefined()
    expect(hasProjectPrefs(prefs)).toBe(true)
    expect(hasProjectPrefs(resolvePreferences(null))).toBe(false)
    expect(hasProjectPrefs(resolvePreferences({}))).toBe(false)
  })
})

describe("sound mode & tone migration", () => {
  it("defaults to directed mode and soft-dual tone when nothing is stored", () => {
    expect(resolveSoundMode()).toBe("directed")
    expect(resolveSoundTone()).toBe("soft-dual")
    expect(DEFAULT_NOTIFICATION_PREFERENCES.soundMode).toBe("directed")
    expect(DEFAULT_NOTIFICATION_PREFERENCES.soundTone).toBe("soft-dual")
  })

  it("maps legacy boolean sound settings cleanly onto soundMode", () => {
    const muted = resolvePreferences({ sound: false })
    expect(muted.soundMode).toBe("off")
    expect(muted.sound).toBe(false)

    const legacyOn = resolvePreferences({ sound: true })
    expect(legacyOn.soundMode).toBe("directed")
    expect(legacyOn.sound).toBe(true)
  })

  it("prefers explicit soundMode over legacy boolean sound and keeps them aligned", () => {
    const all = resolvePreferences({ sound: false, soundMode: "all" })
    expect(all.soundMode).toBe("all")
    expect(all.sound).toBe(true)

    const off = resolvePreferences({ sound: true, soundMode: "off" })
    expect(off.soundMode).toBe("off")
    expect(off.sound).toBe(false)
  })

  it("falls back safely on invalid soundMode or soundTone values", () => {
    const bad = resolvePreferences({
      soundMode: "loud" as never,
      soundTone: "airhorn" as never,
      lastSoundMode: "off" as never,
    })
    expect(bad.soundMode).toBe("directed")
    expect(bad.soundTone).toBe("soft-dual")
    expect(bad.lastSoundMode).toBeUndefined()
  })

  it("omits lastSoundMode own key when not present on stored preferences", () => {
    const resolved = resolvePreferences({})
    expect(Object.prototype.hasOwnProperty.call(resolved, "lastSoundMode")).toBe(false)
  })

  it("withSoundMode & toggleQuickMuteSound remember and restore the previous audible mode", () => {
    const allPrefs = withSoundMode(DEFAULT_NOTIFICATION_PREFERENCES, "all")
    expect(allPrefs.soundMode).toBe("all")
    expect(allPrefs.sound).toBe(true)
    expect(allPrefs.lastSoundMode).toBe("all")

    const muted = toggleQuickMuteSound(allPrefs)
    expect(muted.soundMode).toBe("off")
    expect(muted.sound).toBe(false)
    expect(muted.lastSoundMode).toBe("all")

    const restored = toggleQuickMuteSound(muted)
    expect(restored.soundMode).toBe("all")
    expect(restored.sound).toBe(true)

    const fromFreshMuted = toggleQuickMuteSound(resolvePreferences({ sound: false }))
    expect(fromFreshMuted.soundMode).toBe("directed")
    expect(fromFreshMuted.sound).toBe(true)
  })
})
