/** @jest-environment jsdom */

import {
  clearLockScreenPreferences,
  DEFAULT_MIRRORED_PREFERENCES,
  readLockScreenPreferences,
  writeLockScreenPreferences,
  readAccountTheme,
  writeAccountTheme,
} from "./lock-screen-preferences"
import { DEFAULT_LOCK_SCREEN } from "@cognia/plugin-contract/types/appearance/lock-screen"
import type { Wallpaper } from "@cognia/plugin-contract/types/appearance/index"

const ACCOUNT_A = "acct-alpha"
const ACCOUNT_B = "acct-beta"
const KEY_A = `cognia-account-${ACCOUNT_A}:lock-screen-appearance`

beforeEach(() => {
  localStorage.clear()
})

describe("account theme mirror", () => {
  it("keeps light, dark, and system preferences isolated by account", () => {
    writeAccountTheme("alpha", "dark")
    writeAccountTheme("beta", "light")
    writeAccountTheme("gamma", "system")
    expect(localStorage.getItem("cognia-account-alpha:theme")).toBe("dark")
    expect(readAccountTheme("alpha")).toBe("dark")
    expect(readAccountTheme("beta")).toBe("light")
    expect(readAccountTheme("gamma")).toBe("system")
    expect(readAccountTheme("unknown")).toBeNull()
    expect(readAccountTheme(null)).toBeNull()
  })

  it("ignores invalid cached modes", () => {
    localStorage.setItem("cognia-account-alpha:theme", "invalid")
    expect(readAccountTheme("alpha")).toBeNull()
  })

  it("tolerates unavailable storage", () => {
    const read = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    const write = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    try {
      expect(readAccountTheme("alpha")).toBeNull()
      expect(() => writeAccountTheme("alpha", "dark")).not.toThrow()
    } finally {
      read.mockRestore()
      write.mockRestore()
    }
  })
})

describe("lock screen preference mirror (A08, A09)", () => {
  it("returns the defaults when nothing has been written or account id is null", () => {
    expect(readLockScreenPreferences(ACCOUNT_A)).toEqual(DEFAULT_MIRRORED_PREFERENCES)
    expect(readLockScreenPreferences(null)).toEqual(DEFAULT_MIRRORED_PREFERENCES)
  })

  it("round-trips settings and mirrored custom wallpapers isolated per account", () => {
    const customGrad: Wallpaper = {
      id: "wp_custom_grad",
      name: "My Gradient",
      kind: "gradient",
      source: { kind: "gradient", css: "linear-gradient(135deg, #111, #333)" },
      builtin: false,
      createdAt: 1,
    }
    writeLockScreenPreferences(ACCOUNT_A, {
      settings: {
        ...DEFAULT_LOCK_SCREEN,
        backdrop: "pinned",
        pinnedWallpaperId: "wp_custom_grad",
        greeting: "custom",
        customGreeting: "Hello Alpha",
        dim: 0.7,
        clock: "timeAndDate",
      },
      activeWallpaperId: "wp_custom_grad",
      wallpapers: [customGrad],
    })
    const readA = readLockScreenPreferences(ACCOUNT_A)
    expect(readA.settings.backdrop).toBe("pinned")
    expect(readA.settings.customGreeting).toBe("Hello Alpha")
    expect(readA.settings.dim).toBe(0.7)
    expect(readA.activeWallpaperId).toBe("wp_custom_grad")
    expect(readA.wallpapers).toEqual([customGrad])

    // Account B stays completely isolated and never reads Account A's greeting or wallpaper.
    const readB = readLockScreenPreferences(ACCOUNT_B)
    expect(readB).toEqual(DEFAULT_MIRRORED_PREFERENCES)
  })

  it("fills in fields an older build never wrote", () => {
    localStorage.setItem(KEY_A, JSON.stringify({ settings: { backdrop: "solid" } }))
    const read = readLockScreenPreferences(ACCOUNT_A)
    expect(read.settings.backdrop).toBe("solid")
    expect(read.settings.dim).toBe(DEFAULT_LOCK_SCREEN.dim)
    expect(read.settings.showAvatar).toBe(DEFAULT_LOCK_SCREEN.showAvatar)
  })

  it("refuses an unrecognised backdrop rather than rendering nothing", () => {
    localStorage.setItem(KEY_A, JSON.stringify({ settings: { backdrop: "hologram" } }))
    expect(readLockScreenPreferences(ACCOUNT_A).settings.backdrop).toBe(
      DEFAULT_LOCK_SCREEN.backdrop
    )
  })

  it("degrades to the defaults on malformed JSON", () => {
    localStorage.setItem(KEY_A, "{not json")
    expect(readLockScreenPreferences(ACCOUNT_A)).toEqual(DEFAULT_MIRRORED_PREFERENCES)
  })

  it("ignores a non-string wallpaper id", () => {
    localStorage.setItem(KEY_A, JSON.stringify({ settings: {}, activeWallpaperId: 42 }))
    expect(readLockScreenPreferences(ACCOUNT_A).activeWallpaperId).toBeNull()
  })

  it("clears the mirror for an account", () => {
    writeLockScreenPreferences(ACCOUNT_A, {
      settings: DEFAULT_LOCK_SCREEN,
      activeWallpaperId: "wp-1",
    })
    clearLockScreenPreferences(ACCOUNT_A)
    expect(readLockScreenPreferences(ACCOUNT_A)).toEqual(DEFAULT_MIRRORED_PREFERENCES)
  })

  it("survives storage that throws on read", () => {
    const original = Storage.prototype.getItem
    Storage.prototype.getItem = () => {
      throw new Error("blocked")
    }
    try {
      expect(readLockScreenPreferences(ACCOUNT_A)).toEqual(DEFAULT_MIRRORED_PREFERENCES)
    } finally {
      Storage.prototype.getItem = original
    }
  })

  it("survives storage that throws on write", () => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = () => {
      throw new Error("quota")
    }
    try {
      expect(() =>
        writeLockScreenPreferences(ACCOUNT_A, {
          settings: DEFAULT_LOCK_SCREEN,
          activeWallpaperId: null,
        })
      ).not.toThrow()
    } finally {
      Storage.prototype.setItem = original
    }
  })

  it("survives a clear that throws", () => {
    const original = Storage.prototype.removeItem
    Storage.prototype.removeItem = () => {
      throw new Error("blocked")
    }
    try {
      expect(() => clearLockScreenPreferences(ACCOUNT_A)).not.toThrow()
    } finally {
      Storage.prototype.removeItem = original
    }
  })
})
