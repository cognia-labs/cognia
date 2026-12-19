import { resolveAcpFeatureProfile } from "./feature-profile"

describe("resolveAcpFeatureProfile", () => {
  const desktopHost = {
    kind: "desktop" as const,
    fs: { read: true, write: true },
    terminal: true,
    terminalAuth: true,
    elicitation: { form: true, url: true, durableInteraction: true },
    preview: {
      compaction: true,
      notices: true,
      providers: true,
      dynamicMcp: true,
      nes: true,
      identifiedPlans: true,
      previewToolNames: true,
      sessionFork: true,
    },
  }

  it("enables stable host-backed capabilities by default (including v1.22–v1.38 stabilized features)", () => {
    const profile = resolveAcpFeatureProfile({ role: "client", host: desktopHost })

    expect(profile.clientCapabilities).toMatchObject({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
      auth: { terminal: true },
      elicitation: { form: {}, url: {} },
      subagents: {},
      plan: {},
      session: {
        configOptions: { boolean: {} },
        compaction: {},
        notices: {},
      },
    })
    expect(profile.preview.previewToolNames.advertised).toBe(true)
    expect(profile.preview.identifiedPlans.advertised).toBe(true)
    expect(profile.preview.compaction.advertised).toBe(true)
    expect(profile.preview.notices.advertised).toBe(true)
    // Still-unstable features remain opt-in.
    expect(profile.preview.providers.advertised).toBe(false)
    expect(profile.preview.dynamicMcp.advertised).toBe(false)
    expect(profile.preview.nes.advertised).toBe(false)
    expect(profile.preview.sessionFork.advertised).toBe(false)
  })

  it.each([false, null])("treats explicit elicitation %s as a kill switch", (enabled) => {
    const profile = resolveAcpFeatureProfile({
      role: "client",
      host: desktopHost,
      elicitationEnabled: enabled,
    })

    expect(profile.clientCapabilities.elicitation).toBeUndefined()
  })

  it("requires a durable controller before headless advertises elicitation", () => {
    const profile = resolveAcpFeatureProfile({
      role: "client",
      host: {
        ...desktopHost,
        kind: "headless",
        terminal: false,
        terminalAuth: false,
        elicitation: { form: true, url: true, durableInteraction: false },
      },
      elicitationEnabled: true,
    })

    expect(profile.clientCapabilities.terminal).toBeUndefined()
    expect(profile.clientCapabilities.auth).toBeUndefined()
    expect(profile.clientCapabilities.elicitation).toBeUndefined()
  })

  it("advertises each preview capability only when enabled and host-backed, honoring kill switches", () => {
    const profile = resolveAcpFeatureProfile({
      role: "client",
      host: {
        ...desktopHost,
        preview: { ...desktopHost.preview, providers: false },
      },
      preview: { compaction: true, providers: true, nes: true, identifiedPlans: false },
    })

    expect(profile.preview.compaction.advertised).toBe(true)
    expect(profile.preview.nes.advertised).toBe(true)
    expect(profile.preview.providers.advertised).toBe(false)
    expect(profile.clientCapabilities.session?.compaction).toEqual({})
    expect(profile.clientCapabilities.nes).toEqual({})
    expect(profile.clientCapabilities.plan).toBeUndefined()
  })

  it("advertises notices by default on presentation hosts and respects host support and kill switches", () => {
    expect(
      resolveAcpFeatureProfile({ role: "client", host: desktopHost }).clientCapabilities.session
        ?.notices
    ).toEqual({})
    expect(
      resolveAcpFeatureProfile({ role: "client", host: desktopHost, preview: { notices: false } })
        .clientCapabilities.session?.notices
    ).toBeUndefined()
    expect(
      resolveAcpFeatureProfile({
        role: "client",
        host: { ...desktopHost, preview: { ...desktopHost.preview, notices: false } },
        preview: { notices: true },
      }).clientCapabilities.session?.notices
    ).toBeUndefined()
  })

  it("never advertises ACP v2 from the v1 feature profile", () => {
    const profile = resolveAcpFeatureProfile({ role: "agent", host: desktopHost })
    expect(profile.protocol).toEqual({ wireVersion: 1, schemaVersion: "1.38.0" })
    expect(profile.advertisedVersions).toEqual([1])
  })
})
