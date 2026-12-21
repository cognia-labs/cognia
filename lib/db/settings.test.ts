/** @jest-environment jsdom */
// Coverage for the singleton settings module — get/save defaults, partial
// patches, and the alwaysAllow tool list helpers.

import { createDbTestFixture } from "./test-fixture"
import type { AppSettings } from "@cognia/agent-config-types"

// Off a paired client the real mirror is `null`; tests that need one say so.
jest.mock("@/lib/settings/mirror-to-host", () => ({ prepareSettingsMirror: jest.fn(() => null) }))
import { prepareSettingsMirror } from "@/lib/settings/mirror-to-host"
import { DEFAULT_BACKGROUND_SETTINGS } from "@cognia/plugin-contract/types/appearance/index"
import { DEFAULT_UPDATE_SETTINGS } from "@cognia/agent-config-types"
import { DEFAULT_AUTO_ROUTING } from "@cognia/provider-types/auto-router"
import { DEFAULTS, addAlwaysAllow, getSettings, removeAlwaysAllow, saveSettings } from "./settings"
import { getDb } from "./schema"
import { freshInstallWebReader } from "@/lib/web/reader/reader-settings"
import { exportSettingsProfile, importSettingsProfile } from "@/lib/settings/profile-transfer"

const dbFixture = createDbTestFixture({ emptyTables: ["settings"] })
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("getSettings", () => {
  it("does not opt a legacy settings row into either dictation upload", async () => {
    const { dictation: _prefs, ...legacy } = DEFAULTS
    await getDb().settings.put(legacy)
    expect((await getSettings()).dictation).toBeUndefined()
  })

  it("applies a queued metadata mutation against the latest saved preferences", async () => {
    const edit = saveSettings(
      { backupAutoSchedule: { enabled: false, intervalDays: 7, retainCount: 3, dirPath: "/new" } },
      { mirrorToHost: false }
    )
    const stamp = saveSettings(
      (current) => ({
        backupAutoSchedule: {
          ...current.backupAutoSchedule!,
          lastRunAt: "2026-10-21T00:00:00.000Z",
        },
      }),
      { mirrorToHost: false }
    )
    await Promise.all([edit, stamp])
    expect((await getSettings()).backupAutoSchedule).toMatchObject({
      enabled: false,
      dirPath: "/new",
      intervalDays: 7,
      lastRunAt: "2026-10-21T00:00:00.000Z",
    })
  })
  it("gives a row without a reader profile the fresh-install defaults", async () => {
    const { webReader: _reader, ...withoutReader } = DEFAULTS
    await getDb().settings.put({
      ...withoutReader,
      webTools: { enabled: true, alwaysDistill: true },
    })
    expect((await getSettings()).webReader).toEqual(freshInstallWebReader())
    const imported = importSettingsProfile({
      schema: "cognia-settings",
      version: 1,
      settings: { theme: "dark" },
    })
    if (!imported.ok) throw new Error("Expected valid profile")
    await saveSettings(imported.patch)
    expect((await getDb().settings.get("singleton"))?.webReader).toEqual(freshInstallWebReader())
  })
  it("applies portable search preferences without losing local credentials or endpoint grants", async () => {
    await saveSettings({
      searchProviders: {
        ...DEFAULTS.searchProviders!,
        searxng: {
          providerId: "searxng",
          enabled: false,
          priority: 8,
          apiKey: "local",
          apiKeys: ["rotated"],
          cx: "local-cx",
          baseUrl: "https://local.example",
          allowPrivateEndpoint: true,
        },
      },
    })
    const incoming = exportSettingsProfile(
      {
        ...DEFAULTS,
        searchProviders: {
          ...DEFAULTS.searchProviders!,
          searxng: {
            providerId: "searxng",
            enabled: true,
            priority: 1,
            apiKey: "remote",
            baseUrl: "https://remote.example",
            allowPrivateEndpoint: false,
          },
        },
      },
      "2026-10-19T00:00:00.000Z"
    )
    const imported = importSettingsProfile(incoming)
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error("Expected valid profile")
    const settings = await saveSettings(imported.patch)
    expect(settings.searchProviders?.searxng).toMatchObject({
      enabled: true,
      priority: 1,
      apiKey: "local",
      apiKeys: ["rotated"],
      cx: "local-cx",
      baseUrl: "https://local.example",
      allowPrivateEndpoint: true,
    })
  })
  it("distinguishes fresh, explicit and future reader profiles without writing", async () => {
    const put = jest.spyOn(getDb().settings, "put")
    expect((await getSettings()).webReader).toEqual(freshInstallWebReader())
    expect(put).not.toHaveBeenCalled()
    put.mockRestore()

    const { webReader: _reader, ...legacy } = DEFAULTS
    const explicit = { ...freshInstallWebReader(), distillation: "best-effort" as const }
    await getDb().settings.put({ ...legacy, webReader: explicit })
    expect((await getSettings()).webReader).toEqual(explicit)
    const future = { version: 9, futureReader: { enabled: true }, opaque: "retain" }
    await getDb().settings.put({ ...legacy, webReader: future })
    expect((await getSettings()).webReader).toEqual(future)
    expect((await getDb().settings.get("singleton"))?.webReader).toEqual(future)
  })

  it("merges provider defaults per provider for older settings rows", async () => {
    await getDb().settings.put({
      ...DEFAULTS,
      searchProviders: {
        tavily: { apiKey: "raw-plaintext-ignored", enabled: true, priority: 4 },
      } as AppSettings["searchProviders"],
    })
    const providers = (await getSettings()).searchProviders!
    expect(providers.tavily).toMatchObject({
      providerId: "tavily",
      apiKey: "",
      enabled: true,
      priority: 4,
    })
    for (const id of ["deepseek", "tinyfish", "searxng"] as const) {
      expect(providers[id]).toMatchObject({ providerId: id, enabled: false })
    }
  })
  it("defaults new and existing settings to anime icons and persists both styles", async () => {
    expect((await getSettings()).settingsIconStyle).toBe("anime")
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      builtinTools: { ...DEFAULTS.builtinTools },
    })
    expect((await getSettings()).settingsIconStyle).toBe("anime")
    for (const settingsIconStyle of ["ordinary", "anime"] as const) {
      await saveSettings({ settingsIconStyle })
      getDb().close()
      await getDb().open()
      expect((await getSettings()).settingsIconStyle).toBe(settingsIconStyle)
    }
  })

  it("rejects a scoped save when the account changes during its settings read", async () => {
    const db = getDb()
    let active = true
    const originalGet = db.settings.get.bind(db.settings)
    const read = jest.spyOn(db.settings, "get").mockImplementationOnce(() =>
      originalGet("singleton").then((row) => {
        active = false
        return row
      })
    )
    const put = jest.spyOn(db.settings, "put")
    try {
      await expect(
        saveSettings(
          { theme: "dark" },
          {
            mirrorToHost: false,
            scope: {
              db,
              assertActive: () => {
                if (!active) throw new Error("Scope changed")
              },
            },
          }
        )
      ).rejects.toThrow("Scope changed")
      expect(put).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      put.mockRestore()
    }
  })

  it("follows the current system on a fresh install and on subsequent reads", async () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-Hans-CN"])
    try {
      expect(await getSettings()).toMatchObject({ language: "zh-CN", languageMode: "system" })
      await saveSettings({ theme: "dark" })
      languages.mockReturnValue(["en-GB"])
      expect(await getSettings()).toMatchObject({
        language: "en",
        languageMode: "system",
        theme: "dark",
      })
    } finally {
      languages.mockRestore()
    }
  })

  it("preserves a legacy explicit locale and allows returning to system mode", async () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"])
    try {
      await getDb().settings.put({
        id: "singleton",
        permissionMode: "default",
        alwaysAllowTools: [],
        builtinTools: { ...DEFAULTS.builtinTools },
        language: "en",
      })
      expect(await getSettings()).toMatchObject({ language: "en", languageMode: "manual" })
      expect(await saveSettings({ languageMode: "system" })).toMatchObject({
        language: "zh-CN",
        languageMode: "system",
      })
      expect(await saveSettings({ language: "en" })).toMatchObject({
        language: "en",
        languageMode: "manual",
      })
      expect(await getSettings()).toMatchObject({ language: "en", languageMode: "manual" })
    } finally {
      languages.mockRestore()
    }
  })

  it("returns the canonical defaults when nothing has been written", async () => {
    const s = await getSettings()
    expect(s.id).toBe("singleton")
    expect(s.permissionMode).toBe("default")
    expect(s.alwaysAllowTools).toEqual([])
    expect(s.theme).toBe("system")
    expect(s.fontScale).toBe("md")
    expect(s.searchEnabled).toBe(false)
    expect(s.searchProviders).toBeDefined()
    expect(s.updates).toEqual(DEFAULT_UPDATE_SETTINGS)
    expect(s.browserCookieImportEnabled).toBe(false)
    expect(s.remoteBrowserEnabled).toBe(false)
    expect(s.geminiModel).toBe("gemini-3.1-flash-tts-preview")
    expect(s.mistralModel).toBe("voxtral-mini-tts-2603")
    expect(s.mistralResponseFormat).toBe("mp3")
    expect(s.xiaomiModel).toBe("mimo-v2-tts")
    expect(s.realtimeModel).toBe("gpt-realtime-2.1")
    expect(s.localOpenaiBaseUrl).toBe("")
    expect(s.localOpenaiModel).toBe("")
    expect(s.localOpenaiVoice).toBe("")
    expect(s.localOpenaiSpeed).toBe(1)
    expect(s.localOpenaiResponseFormat).toBe("mp3")
    expect(s.localOpenaiTimeoutMs).toBe(60_000)
    expect(s.customLimitsSources).toEqual([])
    expect(s.limitsQueryEnabledAccounts).toEqual([])
    expect(s.behaviorTelemetry).toMatchObject({
      enabled: false,
      destinations: { local: true, remote: false },
      categories: { chat: true, workflow: true, connector: true, agentTeam: true, system: true },
      sampleRate: 1,
      retentionDays: 30,
      maxStoredEvents: 10_000,
    })
  })

  it("keeps a user's update preference over the default", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      updates: { autoCheck: false },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()
    expect(s.updates).toEqual({ ...DEFAULT_UPDATE_SETTINGS, autoCheck: false })
  })

  it("preserves the complete persisted web-tools policy", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      webTools: {
        enabled: true,
        preferCognia: true,
        alwaysDistill: true,
        allowPrivateHosts: true,
      },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    expect((await getSettings()).webTools).toEqual({
      enabled: true,
      preferCognia: true,
      alwaysDistill: true,
      allowPrivateHosts: true,
    })
  })

  it("ships the circuit-breaker defaults on a fresh install", async () => {
    expect((await getSettings()).searchProviderHealth).toEqual({
      enabled: true,
      failureThreshold: 3,
      cooldownMs: 30_000,
    })
  })

  it("normalizes a persisted health block back inside the supported ranges", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      searchProviderHealth: { enabled: "yes", failureThreshold: 99, cooldownMs: -1 },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    expect((await getSettings()).searchProviderHealth).toEqual({
      enabled: true,
      failureThreshold: 10,
      cooldownMs: 5_000,
    })
  })

  it("backfills the health block for a row saved before the field existed", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    expect((await getSettings()).searchProviderHealth).toEqual({
      enabled: true,
      failureThreshold: 3,
      cooldownMs: 30_000,
    })
  })

  it("normalizes legacy research sources and removes the retired DuckDuckGo choice", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      customSearchSources: [
        { id: "docs", name: "https://docs.example.com/path" },
        { id: "needs-domain", name: "Internal handbook" },
      ],
      defaultSearchSources: ["google", "wikipedia", "duckduckgo", "docs", "needs-domain"],
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    const settings = await getSettings()
    expect(settings.customSearchSources).toEqual([
      { id: "docs", name: "https://docs.example.com/path", domain: "docs.example.com" },
      { id: "needs-domain", name: "Internal handbook" },
    ])
    expect(settings.defaultSearchSources).toEqual(["google", "wikipedia", "docs", "needs-domain"])
  })

  it.each(["edge", "openai-realtime", "removed-provider"])(
    "normalizes an unavailable persisted TTS provider (%s)",
    async (ttsProvider) => {
      await getDb().settings.put({
        id: "singleton",
        permissionMode: "default",
        alwaysAllowTools: [],
        ttsProvider,
      } as unknown as Awaited<ReturnType<typeof getSettings>>)
      expect((await getSettings()).ttsProvider).toBe("system")
    }
  )

  it("fills appearance defaults when missing", async () => {
    const s = await getSettings()
    // Asserted against the shared constant rather than a hand-copied literal,
    // which is how `focalX` / `focalY` could be added to the defaults and leave
    // this expectation stale (and the suite red) without anyone noticing.
    expect(s.background).toEqual(DEFAULT_BACKGROUND_SETTINGS)
    expect(s.wallpapers).toEqual([])
    expect(s.customCss).toBe("")
    expect(s.customCssEnabled).toBe(false)
    expect(s.importedVscodeThemes).toEqual([])
  })

  it("merges routing defaults under a partial autoRouting block, ignoring difficultyRouting", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      autoRouting: {
        enabled: true,
        thresholds: { balanced: 0.2, powerful: 0.8 },
        candidateAliases: ["quick", "normal", "deep"],
      },
      difficultyRouting: {
        enabled: true,
        threshold: 0.6,
      },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    const first = await getSettings()
    const second = await getSettings()

    expect(first.autoRouting).toMatchObject({
      enabled: true,
      strategy: DEFAULT_AUTO_ROUTING.strategy,
      defaultSelection: DEFAULT_AUTO_ROUTING.defaultSelection,
      candidateAliases: ["quick", "normal", "deep"],
      thresholds: { balanced: 0.2, powerful: 0.8 },
    })
    expect(first.routingConfig?.strategy).toBe(DEFAULT_AUTO_ROUTING.strategy)
    expect(second.autoRouting).toEqual(first.autoRouting)
  })

  it("merges background defaults under a partial saved row", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      background: { enabled: true, activeId: "wp-1", scope: "chat" },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()
    // Persisted fields win.
    expect(s.background?.enabled).toBe(true)
    expect(s.background?.activeId).toBe("wp-1")
    expect(s.background?.scope).toBe("chat")
    // Missing nested fields filled from defaults.
    expect(s.background?.blurPx).toBe(0)
    expect(s.background?.opacity).toBe(1)
    expect(s.background?.position).toBe("cover")
  })

  it("returns DEFAULT_OCR_SETTINGS for fresh installs", async () => {
    const s = await getSettings()
    expect(s.ocrSettings).toBeDefined()
    expect(s.ocrSettings?.defaultProviderId).toBe("auto")
    expect(s.ocrSettings?.cloudFallbackProviderId).toBe("mistral-ocr")
    expect(s.ocrSettings?.cacheTtlDays).toBe(30)
    expect(s.ocrSettings?.ocrWizardDismissed).toBe(false)
    expect(s.ocrSettings?.platformOverrides).toEqual({})
  })

  it("merges user-supplied OCR overrides under the defaults", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      ocrSettings: {
        defaultProviderId: "mistral-ocr",
        platformOverrides: { windows: ["ocrs", "tesseract-wasm"] },
        ocrWizardDismissed: true,
      },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()
    // Persisted fields win.
    expect(s.ocrSettings?.defaultProviderId).toBe("mistral-ocr")
    expect(s.ocrSettings?.platformOverrides?.windows).toEqual(["ocrs", "tesseract-wasm"])
    expect(s.ocrSettings?.ocrWizardDismissed).toBe(true)
    // Missing fields filled from defaults.
    expect(s.ocrSettings?.cacheTtlDays).toBe(30)
    expect(s.ocrSettings?.defaultFormat).toBe("markdown")
  })

  it("ships live voice off with no deployments on a fresh install", async () => {
    const s = await getSettings()
    expect(s.liveVoice?.enabled).toBe(false)
    expect(s.liveVoice?.region).toBe("global")
    expect(s.liveVoice?.deployments).toEqual([])
  })

  it("ships chat video generation with the agent tool on and no provider chosen", async () => {
    const s = await getSettings()
    expect(s.videoGeneration).toEqual({ agentTool: true })
  })

  it("keeps saved video defaults and fills the agent-tool switch for an older row", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      videoGeneration: { providerId: "doubao", durationSec: 5 },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()
    expect(s.videoGeneration).toEqual({ providerId: "doubao", durationSec: 5, agentTool: true })
  })

  it("merges live-voice defaults under a row saved before a field existed", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      liveVoice: {
        enabled: true,
        region: "cn",
        deployments: [{ id: "d1", provider: "qwen", region: "cn", enabled: true }],
      },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()

    // Persisted fields win.
    expect(s.liveVoice?.enabled).toBe(true)
    expect(s.liveVoice?.region).toBe("cn")
    // Missing nested fields filled from defaults.
    expect(s.liveVoice?.maxCandidates).toBe(3)
    expect(s.liveVoice?.connectTimeoutMs).toBe(10_000)
    expect(s.liveVoice?.historyTurnLimit).toBe(12)
    expect(s.liveVoice?.historyCharacterLimit).toBe(16_000)
  })

  it("keeps a user's deployment list exactly as saved", async () => {
    // An emptied list must stay empty: a defaults-spread would resurrect
    // deployments the user deliberately removed.
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      liveVoice: { enabled: true, deployments: [] },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()

    expect(s.liveVoice?.deployments).toEqual([])
  })

  it("merges defaults under a partially-populated row (forward compat)", async () => {
    // Write only the bare minimum to simulate an older install that didn't
    // know about searchProviders.
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: ["bash"],
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    const s = await getSettings()
    // Persisted field wins.
    expect(s.alwaysAllowTools).toEqual(["bash"])
    // Missing field is filled from defaults.
    expect(s.theme).toBe("system")
    expect(s.searchProviders).toBeDefined()
    expect(s.customLimitsSources).toEqual([])
    expect(s.limitsQueryEnabledAccounts).toEqual([])
    // Newly-introduced nested object is populated from DEFAULT_BUILTIN_TOOLS.
    expect(s.builtinTools).toBeDefined()
    expect(s.builtinTools.fileExtras).toBe(true)
    expect(s.builtinTools.shellAdvanced).toBe(false)
  })

  it("merges behavior telemetry defaults under partial persisted policy", async () => {
    await getDb().settings.put({
      id: "singleton",
      permissionMode: "default",
      alwaysAllowTools: [],
      behaviorTelemetry: {
        enabled: true,
        categories: { chat: false },
        destinations: { remote: true },
      },
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    expect((await getSettings()).behaviorTelemetry).toMatchObject({
      enabled: true,
      destinations: { local: true, remote: true },
      categories: { chat: false, workflow: true, connector: true, agentTeam: true, system: true },
      sampleRate: 1,
      retentionDays: 30,
      maxStoredEvents: 10_000,
    })
  })
})

describe("saveSettings", () => {
  it("persists the patch and returns the merged row", async () => {
    const out = await saveSettings({ theme: "dark", apiKey: "sk-test" })
    expect(out.theme).toBe("dark")
    expect(out.apiKey).toBe("sk-test")
    const fetched = await getSettings()
    expect(fetched.theme).toBe("dark")
    expect(fetched.apiKey).toBe("sk-test")
  })

  it("preserves prior fields not mentioned in the patch", async () => {
    await saveSettings({ theme: "dark" })
    await saveSettings({ apiKey: "sk-test" })
    const fetched = await getSettings()
    expect(fetched.theme).toBe("dark")
    expect(fetched.apiKey).toBe("sk-test")
  })

  it("serializes concurrent writes so no patch is lost to a read-modify-write race", async () => {
    // Without serialization, two concurrent saveSettings calls both call
    // getSettings() against the persisted DB row, then each `put` overwrites
    // the other. This is the exact race that wiped customThemes when
    // createCustomTheme + setActiveCustomTheme fired together — we lock
    // it down here.
    const [a, b] = await Promise.all([
      saveSettings({ theme: "dark" }),
      saveSettings({ apiKey: "sk-test" }),
    ])
    // Both observed the merged result of the chain (the second to land sees
    // the first's write). At minimum, the final fetch must contain BOTH.
    expect(a.id).toBe("singleton")
    expect(b.id).toBe("singleton")
    const fetched = await getSettings()
    expect(fetched.theme).toBe("dark")
    expect(fetched.apiKey).toBe("sk-test")
  })

  it("serializes a long chain of concurrent patches into the same row", async () => {
    // 8 concurrent writes touching disjoint fields — every patch must
    // survive when the queue drains.
    const results = await Promise.all([
      saveSettings({ theme: "dark" }),
      saveSettings({ apiKey: "sk-1" }),
      saveSettings({ language: "zh-CN" }),
      saveSettings({ defaultModel: "model-x" }),
      saveSettings({ activeCustomThemeId: "ct-7" }),
      saveSettings({ colorTheme: "ocean" }),
      saveSettings({ customThemes: [{ id: "ct-7", name: "Imported" }] }),
      saveSettings({
        importedVscodeThemes: [
          {
            customThemeId: "ct-7",
            sourceName: "Imported",
            sourceVariant: "dark",
            importedAt: 0,
            origin: { kind: "json", fileName: "x.json" },
          },
        ],
      }),
    ])
    expect(results).toHaveLength(8)
    const fetched = await getSettings()
    expect(fetched.theme).toBe("dark")
    expect(fetched.apiKey).toBe("sk-1")
    expect(fetched.language).toBe("zh-CN")
    expect(fetched.defaultModel).toBe("model-x")
    expect(fetched.activeCustomThemeId).toBe("ct-7")
    expect(fetched.colorTheme).toBe("ocean")
    expect(fetched.customThemes).toEqual([{ id: "ct-7", name: "Imported" }])
    expect(fetched.importedVscodeThemes).toHaveLength(1)
    expect(fetched.importedVscodeThemes?.[0].customThemeId).toBe("ct-7")
  })
})

describe("saveSettings racing another writer", () => {
  const opts = { mirrorToHost: false } as const

  /** Starts a write the way the account sync applier does, while the save is between read and write. */
  function writeConcurrently(patch: Record<string, unknown>) {
    const db = getDb()
    void db.transaction("rw", db.settings, async () => {
      await db.settings.update("singleton", patch as Partial<AppSettings>)
    })
  }

  it("keeps a key another writer changed after the save read the row", async () => {
    await getDb().settings.put({ ...DEFAULTS, theme: "light" })
    const saved = await saveSettings(() => {
      writeConcurrently({ theme: "dark" })
      return { selectedMicId: "local-mic" }
    }, opts)
    const row = await getDb().settings.get("singleton")
    expect(row).toMatchObject({ theme: "dark", selectedMicId: "local-mic" })
    // The save answers with what it stored, not the stale value it read.
    expect(saved).toMatchObject({ theme: "dark", selectedMicId: "local-mic" })
  })

  it("lets an explicit edit of the same key win over the concurrent write", async () => {
    await getDb().settings.put({ ...DEFAULTS, theme: "light" })
    await saveSettings(() => {
      writeConcurrently({ theme: "dark" })
      return { theme: "system" }
    }, opts)
    expect((await getDb().settings.get("singleton"))?.theme).toBe("system")
  })

  it("never moves updatedAt behind what the other writer stored", async () => {
    await getDb().settings.put({ ...DEFAULTS, updatedAt: 1 })
    const future = Date.now() + 60_000
    await saveSettings(() => {
      writeConcurrently({ updatedAt: future })
      return { fontScale: "lg" }
    }, opts)
    expect((await getDb().settings.get("singleton"))?.updatedAt).toBeGreaterThan(future)
  })
})

describe("saveSettings and the shared language", () => {
  it("keeps the shared language a device that follows the system received", async () => {
    // Another device chose Chinese by hand and the account delivered it; this
    // one follows an English system. An unrelated save used to store English
    // as the shared language, which then overwrote the other device's choice.
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"])
    try {
      await getDb().settings.put({ ...DEFAULTS, language: "zh-CN", languageMode: "system" })
      const saved = await saveSettings({ selectedMicId: "mic" }, { mirrorToHost: false })
      expect(saved).toMatchObject({ language: "en", languageMode: "system" })
      expect(await getDb().settings.get("singleton")).toMatchObject({
        language: "zh-CN",
        languageMode: "system",
      })
    } finally {
      languages.mockRestore()
    }
  })

  it("stores no language for a fresh device that follows the system", async () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"])
    try {
      await saveSettings({ theme: "dark" }, { mirrorToHost: false })
      const row = await getDb().settings.get("singleton")
      expect(row?.languageMode).toBe("system")
      expect(row && Object.hasOwn(row, "language") ? row.language : undefined).toBeUndefined()
      expect((await getSettings()).language).toBe("zh-CN")
    } finally {
      languages.mockRestore()
    }
  })

  it("stores an explicit choice", async () => {
    const languages = jest.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"])
    try {
      await getDb().settings.put({ ...DEFAULTS, language: "en", languageMode: "system" })
      await saveSettings({ language: "zh-CN" }, { mirrorToHost: false })
      expect(await getDb().settings.get("singleton")).toMatchObject({
        language: "zh-CN",
        languageMode: "manual",
      })
    } finally {
      languages.mockRestore()
    }
  })
})

describe("saveSettings on a paired client", () => {
  afterEach(() => jest.mocked(prepareSettingsMirror).mockImplementation(() => null))

  it("writes the Host job and the settings row together", async () => {
    jest.mocked(prepareSettingsMirror).mockImplementation((db) => ({
      async enqueue(patch) {
        await db.mobileOutboundQueue.put({
          id: "job",
          command: "app_settings_update",
          payload: { patch },
          status: "pending",
          attempts: 0,
          createdAt: 1,
          nextAttemptAt: 1,
          idempotencyKey: "k",
          accountId: "a",
          targetId: "t",
        } as never)
        return Object.keys(patch)
      },
    }))
    await saveSettings({ theme: "dark" })
    expect((await getDb().settings.get("singleton"))?.theme).toBe("dark")
    expect(await getDb().mobileOutboundQueue.count()).toBe(1)
  })

  it("fails the save, and stores nothing, when the job cannot be queued", async () => {
    // The enqueue used to be swallowed after the local write committed: the
    // phone showed the new value, the Host never heard of it, and no queue row
    // existed for the offline banner to report or a retry to send.
    await getDb().settings.put({ ...DEFAULTS, theme: "light" })
    jest.mocked(prepareSettingsMirror).mockImplementation(() => ({
      async enqueue() {
        throw new Error("queue unavailable")
      },
    }))
    await expect(saveSettings({ theme: "dark" })).rejects.toThrow("queue unavailable")
    expect((await getDb().settings.get("singleton"))?.theme).toBe("light")
    expect(await getDb().mobileOutboundQueue.count()).toBe(0)
  })
})

describe("addAlwaysAllow", () => {
  it("adds a tool when missing", async () => {
    await addAlwaysAllow("Bash")
    expect((await getSettings()).alwaysAllowTools).toEqual(["Bash"])
  })

  it("is a no-op when the tool is already present", async () => {
    await addAlwaysAllow("Bash")
    await addAlwaysAllow("Bash")
    expect((await getSettings()).alwaysAllowTools).toEqual(["Bash"])
  })
})

describe("removeAlwaysAllow", () => {
  it("filters the named tool out", async () => {
    await addAlwaysAllow("A")
    await addAlwaysAllow("B")
    await removeAlwaysAllow("A")
    expect((await getSettings()).alwaysAllowTools).toEqual(["B"])
  })

  it("does not throw when the tool isn't present", async () => {
    await expect(removeAlwaysAllow("missing")).resolves.toBeUndefined()
  })
})

describe("connection closed mid-operation (plugin schema bump)", () => {
  /**
   * What Dexie rejects with when `close()` lands on an in-flight request —
   * the exact pair the boot-time report carried ("settings.load failed
   * DatabaseClosedError: TransactionInactiveError").
   */
  function closedError(): Error {
    const err = new Error(
      "Failed to execute 'get' on 'IDBObjectStore': The transaction is inactive or finished."
    )
    err.name = "DatabaseClosedError"
    return err
  }

  it("re-reads instead of stranding the caller on defaults", async () => {
    await saveSettings({ theme: "dark" })
    const table = getDb().settings
    const get = jest.spyOn(table, "get").mockImplementationOnce(() => {
      // `SettingsHydrator` and `PluginRuntimeInitializer` mount as siblings, so
      // this read is regularly in flight when the plugin table bridge does
      // close() → version(n).stores(patch) → open() on the shared connection.
      return Promise.reject(closedError()) as ReturnType<typeof table.get>
    })
    try {
      const s = await getSettings()
      // The persisted row, NOT DEFAULTS — the whole point of the retry.
      expect(s.theme).toBe("dark")
      expect(get).toHaveBeenCalledTimes(2)
    } finally {
      get.mockRestore()
    }
  })

  it("does not drop a settings write that raced the same close", async () => {
    const table = getDb().settings
    const put = jest.spyOn(table, "put").mockImplementationOnce(() => {
      return Promise.reject(closedError()) as ReturnType<typeof table.put>
    })
    try {
      const out = await saveSettings({ theme: "light", fontScale: "lg" })
      expect(out.theme).toBe("light")
      expect(out.fontScale).toBe("lg")
      expect((await getSettings()).theme).toBe("light")
      expect(put).toHaveBeenCalledTimes(2)
    } finally {
      put.mockRestore()
    }
  })

  it("still surfaces a genuine failure rather than retrying forever", async () => {
    const table = getDb().settings
    const boom = new Error("disk is on fire")
    boom.name = "UnknownError"
    const get = jest.spyOn(table, "get").mockImplementation(() => {
      return Promise.reject(boom) as ReturnType<typeof table.get>
    })
    try {
      await expect(getSettings()).rejects.toThrow("disk is on fire")
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      get.mockRestore()
    }
  })

  it("aligns webdavSync.lastSyncAt with committed updatedAt when stampWebDavLastSyncAt is set", async () => {
    const futureUpdatedAt = Date.now() + 60_000
    await getDb().settings.put({
      ...(await getSettings()),
      id: "singleton",
      updatedAt: futureUpdatedAt,
    })
    const saved = await saveSettings(
      (current) => ({
        webdavSync: { ...current.webdavSync, enabled: true, lastSyncAt: new Date(0).toISOString() },
      }),
      { mirrorToHost: false, stampWebDavLastSyncAt: true }
    )
    expect(saved.updatedAt).toBe(futureUpdatedAt + 1)
    expect(Date.parse(saved.webdavSync?.lastSyncAt ?? "")).toBe(saved.updatedAt)
  })
})

it("keeps standalone CLI provider selection in memory without changing the stored profile", async () => {
  const { bindCliSessionSettings } = await import("./settings")
  const g = globalThis as Record<string, unknown>
  const cli = g.__COGNIA_CLI__,
    headless = g.__COGNIA_HEADLESS__
  const stored = await getSettings()
  const profile = { ...stored, defaultModel: "test-local-model" }
  expect(() => bindCliSessionSettings(profile)).toThrow()
  try {
    g.__COGNIA_CLI__ = g.__COGNIA_HEADLESS__ = true
    const stop = bindCliSessionSettings(profile)
    try {
      expect((await getSettings()).defaultModel).toBe("test-local-model")
      expect(() => bindCliSessionSettings(profile)).toThrow()
    } finally {
      stop()
    }
    expect((await getSettings()).defaultModel).toBe(stored.defaultModel)
  } finally {
    g.__COGNIA_CLI__ = cli
    g.__COGNIA_HEADLESS__ = headless
  }
})
