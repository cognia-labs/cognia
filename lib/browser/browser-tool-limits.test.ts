/** @jest-environment jsdom */
/**
 * What the tool descriptions say about each backend, held against the engines:
 * `BROWSER_TOOL_LIMITS` is what an agent reads, and an engine that refuses
 * something the table offers, or does something it denies, fails here.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const mockRuntime = jest.fn()
jest.mock("@/lib/browser/local-client", () => ({
  isUserChromeBrowser: () => false,
  localBrowser: { rpc: (...args: unknown[]) => mockRuntime(...args) },
}))
jest.mock("@/lib/browser/client", () => ({
  browserClient: new Proxy({}, { get: () => async () => ({ ok: true, value: {}, bytes: "AAAA" }) }),
}))
jest.mock("@/lib/browser/passwords", () => ({
  fillCredential: async () => ({ filled: false, username: null }),
}))
jest.mock("@/lib/browser/extensions-client", () => ({
  listExtensions: async () => [
    { id: "x", name: "X", version: "1", enabled: true, popupPath: "popup.html" },
  ],
}))
jest.mock("@/lib/browser/downloads-client", () => ({
  saveDownloadAs: async () => ({ id: "d1", state: "saved" }),
}))
jest.mock("@/lib/tauri", () => ({
  isTauri: () => false,
  transport: { call: async () => ({ removed: 0 }), subscribe: () => () => {} },
}))

import {
  BROWSER_TOOL_DEFINITIONS,
  BROWSER_TOOL_LIMITS,
  type BrowserToolBackend,
  type BrowserToolLimit,
} from "@cognia/plugin-sdk/api/browser"

import { EmbeddedEngine, type BrowserEngine } from "./agent-engine"
import { ExtensionBrowserEngine } from "./extension-engine"
import { LocalChromiumEngine } from "./local-chromium-engine"
import { setActivePaneRect } from "./pane-rect"
import { RemoteChromiumEngine } from "./remote-chromium-engine"

/** The kinds of browser the desktop runtime lets an operation run on, by its own checks. */
const RUNTIME_KINDS = new Map(
  [
    ...readFileSync(
      join(process.cwd(), "services/workspace-runtime/src/browser-service.mjs"),
      "utf8"
    ).matchAll(/this\.assertKind\(session, \[([^\]]*)\], "([^"]+)"\)/g),
  ].map(([, kinds, operation]) => [
    operation!,
    [...kinds!.matchAll(/"([^"]+)"/g)].map(([, kind]) => kind!),
  ])
)

const unsupported = () =>
  Object.assign(new Error("not supported"), { code: "browser_feature_unsupported" })

const local = (backend: "local-chromium" | "user-chrome") => () => {
  const kind = backend === "user-chrome" ? "user-chrome" : "local"
  mockRuntime.mockImplementation(async (operation: string) => {
    if (RUNTIME_KINDS.get(operation)?.includes(kind) === false) throw unsupported()
    return { ok: true, url: "https://a.test/", entries: {} }
  })
  return new LocalChromiumEngine("s1", backend)
}
const ENGINES: Record<BrowserToolBackend, () => BrowserEngine> = {
  embedded: () => new EmbeddedEngine(),
  "local-chromium": local("local-chromium"),
  "user-chrome": local("user-chrome"),
  "remote-chromium": () =>
    new RemoteChromiumEngine("s1", { call: (async () => ({ ok: true })) as never }),
  extension: () =>
    new ExtensionBrowserEngine({
      binding: { deviceId: "d1" },
      chatSessionId: "s1",
      transport: async () => ({ ok: true }),
      readFile: async () => new Uint8Array(),
    }),
}

const only = <T>(method: T | undefined): T => {
  if (!method) throw unsupported()
  return method
}
/** What the tool calls on the engine for a given choice. */
const CALLS: Record<string, (engine: BrowserEngine, value?: string) => Promise<unknown>> = {
  browser_new_page: (engine) => engine.createPage("https://a.test/"),
  browser_close_page: (engine) => engine.closePage("embedded"),
  browser_drag: (engine) => engine.drag("a", "b"),
  browser_handle_dialog: (engine) => engine.handleDialog({ accept: true }),
  browser_set_files: (engine) => engine.setFiles("a", []),
  browser_screenshot: (engine, scope) =>
    engine.screenshot({ scope: scope as "fullPage" | "element", ref: "a" }),
  browser_act_at: async (engine) => only(engine.actAt).call(engine, 1, 1, "click"),
  browser_network_request: (engine) => engine.networkRequest("r1"),
  browser_pdf: (engine) => engine.pdf(),
  browser_emulate: (engine) => engine.emulate({ offline: true }),
  browser_download: (engine, action) =>
    action === "save"
      ? engine.saveDownload("d1")
      : action === "cancel"
        ? engine.cancelDownload("d1")
        : engine.deleteDownload("d1"),
  browser_cookies: (engine, action) =>
    action === "list" ? engine.listCookies() : engine.clearCookies("a.test"),
  browser_storage: (engine, action) =>
    action === "set"
      ? engine.setStorage("local", "k", "v")
      : action === "clear"
        ? engine.clearStorage("local")
        : engine.getStorage("local"),
  browser_fill_credential: (engine) => engine.fillCredential({ credentialId: "c1" }),
  browser_extensions: (engine) => engine.listExtensions(),
  browser_network_rules: async (engine) =>
    only(engine.networkRules).call(engine, { action: "list" }),
  browser_recordings: async (engine) => only(engine.recordings).call(engine, { action: "list" }),
  browser_tabs_finalize: (engine) => engine.finalizeTabs(),
}

async function worksOn(backend: BrowserToolBackend, tool: string, value?: string) {
  try {
    await CALLS[tool]!(ENGINES[backend](), value)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === "browser_feature_unsupported") return false
    throw error
  }
}

const backends = Object.keys(ENGINES) as BrowserToolBackend[]
const cases = BROWSER_TOOL_LIMITS.flatMap(
  (limit): [string, string | undefined, BrowserToolLimit][] =>
    limit.when
      ? limit.when.values.map((value) => [limit.tool, value, limit])
      : [[limit.tool, undefined, limit]]
)

beforeEach(() => setActivePaneRect({ x: 0, y: 0, width: 10, height: 10 }))
afterEach(() => setActivePaneRect(null))

it("reads the runtime's own checks", () => {
  expect(RUNTIME_KINDS.get("browser.tabs.finalize")).toEqual(["user-chrome"])
  expect(RUNTIME_KINDS.get("browser.cookies.clear")).toEqual(["local", "cloud"])
})

it.each(cases)("says of %s (%s) what the engines do", async (tool, value, limit) => {
  const working: BrowserToolBackend[] = []
  for (const backend of backends) if (await worksOn(backend, tool, value)) working.push(backend)
  expect(working.sort()).toEqual([...limit.backends].sort())
})

it("limits only tools and choices that exist", () => {
  for (const { tool, when } of BROWSER_TOOL_LIMITS) {
    const definition = BROWSER_TOOL_DEFINITIONS[tool as keyof typeof BROWSER_TOOL_DEFINITIONS]
    expect(definition?.name).toBe(tool)
    if (!when) continue
    const properties = definition.parametersSchema.properties as Record<string, { enum?: string[] }>
    expect(properties[when.argument]?.enum).toEqual(expect.arrayContaining([...when.values]))
  }
})
