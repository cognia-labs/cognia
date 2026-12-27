/** @jest-environment jsdom */

import { buildOcrDeps, createOcrRuntimeStatusResolver, detectOcrOsTag } from "./deps"
import { DEFAULT_OCR_SETTINGS, type UserOcrSettings } from "@cognia/plugin-contract/types/ocr/index"
import type { OcrProvider } from "@cognia/plugin-contract/types/ocr/index"
import { transport } from "@/lib/tauri"

jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))

const fakeRegistry = { list: () => [], has: () => false } as unknown as ReturnType<
  typeof import("./registry").getSharedOcrRegistry
>
jest.mock("./registry", () => ({
  getSharedOcrRegistry: () => fakeRegistry,
  shellAllows: () => true,
}))

let mockPlatform: "tauri" | "mobile" | "web" | "headless" = "web"
jest.mock("@/lib/platform/detect", () => ({
  detectPlatform: () => mockPlatform,
  isHeadlessHost: () => mockPlatform === "headless",
}))

const sentinelResolver = jest.fn()
jest.mock("./credentials", () => ({
  createOcrCredentialsResolver: () => sentinelResolver,
}))

let mockAppSettings: Record<string, unknown> = {}
jest.mock("@/lib/db/settings", () => ({ getSettings: async () => mockAppSettings }))

function setUserAgent(ua: string) {
  Object.defineProperty(globalThis.navigator, "userAgent", { value: ua, configurable: true })
}

beforeEach(() => {
  mockPlatform = "web"
  mockAppSettings = {}
  ;(transport.call as jest.Mock).mockReset()
})

describe("detectOcrOsTag", () => {
  it("maps the browser shell to 'browser' regardless of OS", () => {
    setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
    expect(detectOcrOsTag("web")).toBe("browser")
  })

  it("detects iOS vs Android on the mobile shell", () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")
    expect(detectOcrOsTag("mobile")).toBe("ios")
    setUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel)")
    expect(detectOcrOsTag("mobile")).toBe("android")
  })

  it("reads the host OS off the UA on the Tauri shell", () => {
    setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
    expect(detectOcrOsTag("tauri")).toBe("windows")
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
    expect(detectOcrOsTag("tauri")).toBe("macos")
    setUserAgent("Mozilla/5.0 (X11; Linux x86_64)")
    expect(detectOcrOsTag("tauri")).toBe("linux")
  })

  it("uses the Node process OS instead of a synthetic browser UA in headless mode", () => {
    const expected =
      process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"
    expect(detectOcrOsTag("headless")).toBe(expected)
  })
})

describe("buildOcrDeps", () => {
  it("fills defaults: shared registry, default settings, detected platform/osTag, real resolver", () => {
    mockPlatform = "web"
    setUserAgent("Mozilla/5.0 (X11; Linux x86_64)")
    const deps = buildOcrDeps()
    expect(deps.registry).toBe(fakeRegistry)
    expect(deps.settings).toBe(DEFAULT_OCR_SETTINGS)
    expect(deps.platform).toBe("web")
    expect(deps.osTag).toBe("browser")
    expect(deps.credentialsResolver).toBe(sentinelResolver)
    expect(deps.attachmentResolver).toBeUndefined()
  })

  it("honours every override", () => {
    const settings: UserOcrSettings = { ...DEFAULT_OCR_SETTINGS, defaultProviderId: "mistral-ocr" }
    const credentialsResolver = jest.fn()
    const attachmentResolver = jest.fn()
    const onResult = jest.fn()
    const runtimeStatus = jest.fn()
    const deps = buildOcrDeps({
      settings,
      platform: "tauri",
      osTag: "windows",
      credentialsResolver,
      attachmentResolver,
      onResult,
      runtimeStatus,
    })
    expect(deps.settings).toBe(settings)
    expect(deps.platform).toBe("tauri")
    expect(deps.osTag).toBe("windows")
    expect(deps.credentialsResolver).toBe(credentialsResolver)
    expect(deps.attachmentResolver).toBe(attachmentResolver)
    expect(deps.onResult).toBe(onResult)
    expect(deps.runtimeStatus).toBe(runtimeStatus)
  })
})

describe("the data policy", () => {
  const cloud = (id: string) =>
    ({
      id,
      category: "llm-vision",
      credentialKeys: [],
      reusesMainProviderKey: id.endsWith("-vision"),
    }) as unknown as OcrProvider
  const connected = (...ids: string[]) =>
    jest.fn(async () => ({
      secrets: {},
      getMainProviderConnection: async (id: string) =>
        ids.includes(id) ? { apiKey: `FAKE-${id}` } : null,
    }))

  it("keeps automatic selection off a provider it rules out", async () => {
    mockAppSettings = { autoRouting: { dataPolicy: { locality: "local-only" } } }
    const { allowsProvider } = buildOcrDeps({
      credentialsResolver: connected("openai", "google"),
    })
    expect(await allowsProvider?.(cloud("openai-vision"))).toBe(false)
    expect(await allowsProvider?.(cloud("aws-textract"))).toBe(false)
    expect(await allowsProvider?.({ id: "tesseract-wasm", category: "local" } as OcrProvider)).toBe(
      true
    )

    mockAppSettings = { autoRouting: { excludedProviders: ["google"] } }
    expect(await allowsProvider?.(cloud("gemini-vision"))).toBe(false)
    expect(await allowsProvider?.(cloud("openai-vision"))).toBe(true)
  })

  it("asks about the provider that supplies the key, not about its other id", async () => {
    mockAppSettings = {
      autoRouting: { dataPolicy: { locality: "any", allowedProviderIds: ["google"] } },
    }
    const allows = (...ids: string[]) =>
      buildOcrDeps({ credentialsResolver: connected(...ids) }).allowsProvider?.(
        cloud("gemini-vision")
      )
    expect(await allows("google")).toBe(true)
    // The engine would send to the first one connected, which is not allowed.
    expect(await allows("gemini", "google")).toBe(false)
    expect(await allows()).toBe(false)
  })

  it("does not bind the default or the cloud fallback chosen in the OCR settings", async () => {
    mockAppSettings = { autoRouting: { dataPolicy: { locality: "local-only" } } }
    const { allowsProvider } = buildOcrDeps({
      settings: {
        ...DEFAULT_OCR_SETTINGS,
        defaultProviderId: "openai-vision",
        cloudFallbackProviderId: "aws-textract",
      },
      credentialsResolver: connected("openai", "anthropic"),
    })
    expect(await allowsProvider?.(cloud("openai-vision"))).toBe(true)
    expect(await allowsProvider?.(cloud("aws-textract"))).toBe(true)
    expect(await allowsProvider?.(cloud("anthropic-vision"))).toBe(false)
  })
})

describe("headless native OCR status", () => {
  it("probes the server registry through the process transport", async () => {
    mockPlatform = "headless"
    ;(transport.call as jest.Mock).mockResolvedValue(["tesseract"])
    const provider = {
      id: "tesseract-native",
      category: "local",
      shells: { browser: false, tauri: true, capacitor: false },
      credentialKeys: [],
    } as unknown as OcrProvider
    const resolve = createOcrRuntimeStatusResolver(DEFAULT_OCR_SETTINGS, jest.fn())

    await expect(resolve(provider, "headless")).resolves.toMatchObject({
      providerId: "tesseract-native",
      backendBound: true,
      ready: true,
    })
    expect(transport.call).toHaveBeenCalledWith("ocr_list_available_backends", undefined)
  })
})
/** @jest-environment jsdom */

it.each([
  ["ios", "apple-vision", "mlkit-android"],
  ["android", "mlkit-android", "apple-vision"],
])("uses the actual %s text recognition binding", async (platform, expected, other) => {
  const host = globalThis as typeof globalThis & { Capacitor?: object }
  const original = host.Capacitor
  const resolve = createOcrRuntimeStatusResolver(DEFAULT_OCR_SETTINGS, jest.fn())
  const provider = (id: string) =>
    ({
      id,
      label: id,
      extract: jest.fn(),
      category: "local",
      credentialKeys: [],
      shells: { browser: false, tauri: false, capacitor: true },
    }) as OcrProvider
  try {
    host.Capacitor = { getPlatform: () => platform }
    await expect(resolve(provider(expected), "mobile")).resolves.toMatchObject({
      ready: false,
      reason: "backend-not-bound",
    })
    host.Capacitor = {
      ...host.Capacitor,
      PluginHeaders: [
        { name: "CapacitorPluginMlKitTextRecognition", methods: [{ name: "detectText" }] },
      ],
    }
    await expect(resolve(provider(expected), "mobile")).resolves.toMatchObject({ ready: true })
    await expect(resolve(provider(other), "mobile")).resolves.toMatchObject({
      ready: false,
      reason: "unsupported-shell",
    })
  } finally {
    host.Capacitor = original
  }
})
