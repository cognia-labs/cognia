import { getVscodeHostSupervisor, MAX_RESTARTS } from "@/lib/plugin/vscode-shim/host-supervisor"
import {
  authorizeRemoteLspHost,
  invokeActiveLspHost,
  LSP_TAURI_CHANNEL_ID,
} from "./lsp-client-adapter-tauri"
import { onLspHostCrash, superviseLspHost } from "./lsp-host-recovery"

const mockEnsureEditorLspRuntime = jest.fn(async (..._args: unknown[]) => undefined)
const mockInvokeVscodeRpc = jest.fn()
const mockCallRemote = jest.fn()
let mockRemoteTransport: object | null = null

jest.mock("@/lib/lsp/ensure-editor-lsp-runtime", () => ({
  ensureEditorLspRuntime: (...args: unknown[]) => mockEnsureEditorLspRuntime(...args),
}))
jest.mock("@/lib/lsp/host-transport", () => ({
  getRemoteLspTransport: () => mockRemoteTransport,
  waitForLspEventStream: jest.fn(),
}))
jest.mock("@/lib/plugin/core/vscode-loader", () => ({
  invokeVscodeRpc: (...args: unknown[]) => mockInvokeVscodeRpc(...args),
  isVscodeHostAvailable: () => true,
}))

jest.mock("@/lib/tauri/interactive-approval", () => ({
  createInteractiveApprovalScope: () => ({
    authorize: async () => undefined,
    clear: () => undefined,
    call: (...args: unknown[]) => mockCallRemote(...args),
  }),
  InteractiveApprovalRequiredError: class extends Error {},
}))

// The supervisor of the extension hosts looks for a plugin and finds none.
jest.mock("@/lib/plugin/core/manager", () => ({ getPluginManager: () => ({}) }))
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: { getState: () => ({ plugins: {} }) },
}))

const crash = { code: 1, signal: null, intentional: false }
const hosts = getVscodeHostSupervisor()

/** Runs every timer that is due within `ms` and lets what it began settle. */
async function advance(ms: number) {
  await jest.advanceTimersByTimeAsync(ms)
}

describe("language-server host recovery", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    mockEnsureEditorLspRuntime.mockClear()
    mockInvokeVscodeRpc.mockReset()
    mockInvokeVscodeRpc.mockResolvedValue([])
    mockRemoteTransport = null
  })
  afterEach(() => {
    hosts.reset(LSP_TAURI_CHANNEL_ID)
    jest.useRealTimers()
  })

  it("reports a crash once, and no stop that was asked for", () => {
    const listener = jest.fn()
    const unsubscribe = onLspHostCrash(listener)
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash, intentional: true })
    hosts.onExited("acme.extension", { ...crash })
    expect(listener).not.toHaveBeenCalled()
    const exit = { ...crash }
    hosts.onExited(LSP_TAURI_CHANNEL_ID, exit)
    hosts.onStarted("acme.extension")
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(exit)
    unsubscribe()
    hosts.reset(LSP_TAURI_CHANNEL_ID)
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
    expect(listener).toHaveBeenCalledTimes(1)
    hosts.reset("acme.extension")
  })

  it("starts a crashed host again together with its editor servers", async () => {
    const stop = superviseLspHost()
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
    expect(mockEnsureEditorLspRuntime).not.toHaveBeenCalled()
    await advance(1_000)
    expect(mockEnsureEditorLspRuntime).toHaveBeenCalledTimes(1)
    expect(mockEnsureEditorLspRuntime).toHaveBeenCalledWith({}, true)
    expect(mockInvokeVscodeRpc).toHaveBeenCalledWith(LSP_TAURI_CHANNEL_ID, "lsp:status", {})
    await advance(60_000)
    expect(mockEnsureEditorLspRuntime).toHaveBeenCalledTimes(1)
    stop()
  })

  it("waits longer each time and gives up at the limit of the extension hosts", async () => {
    const restart = jest.fn(async () => false)
    const stop = superviseLspHost(restart)
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
    await advance(1_000)
    expect(restart).toHaveBeenCalledTimes(1)
    await advance(1_999)
    expect(restart).toHaveBeenCalledTimes(1)
    await advance(10 * 60_000)
    expect(restart).toHaveBeenCalledTimes(MAX_RESTARTS)
    stop()
  })

  it("counts crashes that follow each other, although each restart worked", async () => {
    const restart = jest.fn(async () => true)
    const stop = superviseLspHost(restart)
    for (let crashes = 0; crashes < MAX_RESTARTS + 2; crashes += 1) {
      hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
      await advance(31_000)
    }
    expect(restart).toHaveBeenCalledTimes(MAX_RESTARTS)
    stop()
  })

  it("leaves the local host alone while a paired Host runs the language servers", async () => {
    const restart = jest.fn(async () => true)
    const stop = superviseLspHost(restart)
    mockRemoteTransport = {}
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
    await advance(60_000)
    expect(restart).not.toHaveBeenCalled()
    stop()
  })

  it("starts the host of a paired Host again when a request finds none", async () => {
    const restart = jest.fn(async () => true)
    const stop = superviseLspHost(restart)
    mockRemoteTransport = {}
    await authorizeRemoteLspHost()
    const ask = (method: string) => invokeActiveLspHost(LSP_TAURI_CHANNEL_ID, method, {})
    const notLoaded = { code: "not_loaded", message: "device LSP host not loaded" }

    mockCallRemote.mockRejectedValue({ code: "timeout", message: "too slow" })
    await expect(ask("lsp:request")).rejects.toMatchObject({ code: "timeout" })
    mockCallRemote.mockRejectedValue(notLoaded)
    await expect(ask("lsp:stop")).rejects.toBe(notLoaded)
    expect(restart).not.toHaveBeenCalled()

    // The request itself still fails: the new host has the text already.
    await expect(ask("lsp:didChange")).rejects.toBe(notLoaded)
    await expect(ask("lsp:didChange")).rejects.toBe(notLoaded)
    expect(restart).toHaveBeenCalledTimes(1)
    await advance(31_000)
    await expect(ask("lsp:didChange")).rejects.toBe(notLoaded)
    expect(restart).toHaveBeenCalledTimes(2)

    // Another paired Host has had no attempt yet.
    mockRemoteTransport = {}
    await authorizeRemoteLspHost()
    await expect(ask("lsp:didChange")).rejects.toBe(notLoaded)
    expect(restart).toHaveBeenCalledTimes(3)
    stop()
    await advance(31_000)
    await expect(ask("lsp:didChange")).rejects.toBe(notLoaded)
    expect(restart).toHaveBeenCalledTimes(3)
  })

  it("restarts nothing after it was switched off", async () => {
    const restart = jest.fn(async () => true)
    const stop = superviseLspHost(restart)
    hosts.onExited(LSP_TAURI_CHANNEL_ID, { ...crash })
    stop()
    await advance(60_000)
    expect(restart).not.toHaveBeenCalled()
  })
})
