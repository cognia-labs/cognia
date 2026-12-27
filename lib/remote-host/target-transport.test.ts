/** @jest-environment jsdom */

const mockImportSigningPrivateKey = jest.fn(async (..._args: unknown[]) => ({ imported: true }))
jest.mock("@/lib/signaling/crypto", () => ({
  importSigningPrivateKey: (...args: unknown[]) => mockImportSigningPrivateKey(...args),
}))

import type { CompanionConfig } from "@/lib/tauri/companion-storage"
import { __setCompanionStorageForTests } from "@/lib/tauri/companion-storage"
import type { Transport } from "@/lib/tauri/transport-types"
import {
  CompanionTransport,
  __setCompanionConfigCacheForTests,
  loadCompanionConfig,
  updateCompanionConfigMetadata,
} from "@/lib/tauri/transport-companion"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { bumpPerformanceSecurityGeneration } from "@/lib/perf/security-generation"
import * as transportInstance from "@/lib/tauri/transport-instance"
import { __resetRoutingForTests, setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import {
  isPairedHostTargetCurrent,
  openRemoteHostTarget,
  pairedHostIdOf,
  type PairedHostTargetDeps,
} from "./target-transport"

const transport: Transport = {
  call: jest.fn(),
  subscribe: jest.fn(() => () => undefined),
}

beforeEach(() => {
  useRemoteHostStore.setState({
    activeHostId: null,
    hosts: [
      {
        id: "local-row",
        label: "Cloud",
        credentialRef: "remote-host:local-row",
        addedAt: 1,
        connectionState: "ready",
        config: {
          baseUrl: "https://cloud.example",
          deviceId: "controller-device",
          deviceKeyThumbprint: "thumb",
          serverVersion: "1.2.3",
          serverFingerprint: "sha256:server",
        },
        featureManifest: {
          schemaVersion: 2,
          hostBuildId: "1.2.3",
          platform: "headless",
          generatedAt: 1,
          hostIdentity: { id: "stable-cloud-id", kind: "cloud" },
          protocol: { min: 1, max: 2 },
          operations: [],
          deviceGrants: ["workflow.run"],
          features: { "workflow.execution": { version: 1, operations: [] } },
          limits: {
            rpcJsonBodyBytes: 64 * 1024,
            skillMaxResources: 50,
            skillMaxResourceBytes: 1,
            skillUploadChunkBytes: 1,
            mcpRequestBodyBytes: 1,
            maxConcurrentProxyCalls: 1,
          },
        },
      },
    ],
  })
})

it("opens an isolated transport by stable Host identity without switching the active Host", async () => {
  const createTransport = jest.fn((_provider: () => CompanionConfig) => transport)
  const target = await openRemoteHostTarget("stable-cloud-id", {
    loadCredential: jest.fn(async () => ({
      devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "private" },
    })),
    createTransport,
  })

  expect(target.host.id).toBe("local-row")
  expect(createTransport.mock.calls[0]?.[0]().devicePrivateKeyJwk?.d).toBe("private")
  expect(useRemoteHostStore.getState().activeHostId).toBeNull()
  target.close()
})

it("fails closed when the stable identity has no usable credential", async () => {
  await expect(
    openRemoteHostTarget("stable-cloud-id", {
      loadCredential: jest.fn(async () => null),
      createTransport: jest.fn(),
    })
  ).rejects.toThrow("credential is unavailable")
})

it("fails closed when the stable Host identity is not configured", async () => {
  await expect(
    openRemoteHostTarget("missing-host", {
      loadCredential: jest.fn(),
      createTransport: jest.fn(),
    })
  ).rejects.toThrow("is not configured")
})

it("uses an inline credential and disposes the isolated transport", async () => {
  const destroy = jest.fn()
  const inlineTransport = { ...transport, destroy }
  useRemoteHostStore.setState((state) => ({
    hosts: state.hosts.map((host) => ({
      ...host,
      config: {
        ...host.config,
        devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "inline-private" },
        signalingPrivateKeyJwk: { kty: "EC", crv: "P-256", d: "signal-private" },
      },
    })),
  }))
  const loadCredential = jest.fn()
  const createTransport = jest.fn((_provider: () => CompanionConfig) => inlineTransport)

  const target = await openRemoteHostTarget("local-row", { loadCredential, createTransport })
  const config = createTransport.mock.calls[0]?.[0]()

  expect(config?.devicePrivateKeyJwk?.d).toBe("inline-private")
  expect(config?.signalingPrivateKeyJwk?.d).toBe("signal-private")
  // ADR-0224 A4: the relay route signs with a CryptoKey, so an always-on host
  // only the relay reaches can still be managed.
  expect(mockImportSigningPrivateKey).toHaveBeenCalledWith({
    kty: "EC",
    crv: "P-256",
    d: "signal-private",
  })
  expect(config?.signalingPrivateKey).toMatchObject({ imported: true })
  expect(loadCredential).not.toHaveBeenCalled()
  target.close()
  expect(destroy).toHaveBeenCalledTimes(1)
})

it("keeps the direct route when the signaling key will not import", async () => {
  mockImportSigningPrivateKey.mockRejectedValueOnce(new Error("bad key"))
  const createTransport = jest.fn((_provider: () => CompanionConfig) => transport)
  const target = await openRemoteHostTarget("local-row", {
    loadCredential: jest.fn(async () => ({
      devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "private" },
      signalingPrivateKeyJwk: { kty: "EC", crv: "P-256", d: "bad" },
    })),
    createTransport,
  })
  const config = createTransport.mock.calls[0]?.[0]()
  expect(config?.devicePrivateKeyJwk?.d).toBe("private")
  expect(config?.signalingPrivateKey).toBeUndefined()
  target.close()
})

describe("one connection per configured Host", () => {
  const credential = { devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "private" } }
  const loadCredential = async () => credential
  const rowConfig = () => useRemoteHostStore.getState().hosts[0]!.config

  afterEach(() => __resetRoutingForTests())

  it("shares one connection between callers and refuses calls on a closed lease", async () => {
    const destroy = jest.fn()
    const stop = jest.fn()
    const shared = {
      call: jest.fn(async () => "answer") as Transport["call"],
      subscribe: jest.fn(() => stop),
      destroy,
    }
    const createTransport = jest.fn(() => shared)
    const first = await openRemoteHostTarget("local-row", { loadCredential, createTransport })
    const second = await openRemoteHostTarget("local-row", { loadCredential, createTransport })
    expect(createTransport).toHaveBeenCalledTimes(1)

    first.transport.subscribe("run://event", jest.fn())
    first.close()
    // The connection stays for the other caller; what the first one left on it does not.
    expect(stop).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()
    await expect(first.transport.call("companion_info")).rejects.toThrow("was closed")
    expect(() => first.transport.subscribe("run://event", jest.fn())).toThrow("was closed")
    await expect(second.transport.call("companion_info")).resolves.toBe("answer")

    second.close()
    second.close()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it("joins the connection of the Host this desktop is driving, and leaves it open", async () => {
    const active = new CompanionTransport({ configProvider: rowConfig })
    const call = jest.spyOn(active, "call").mockResolvedValue("answer")
    const destroy = jest.spyOn(active, "destroy")
    setActiveRemoteTransport(active)
    const createTransport = jest.fn()
    const target = await openRemoteHostTarget("local-row", { loadCredential, createTransport })
    expect(createTransport).not.toHaveBeenCalled()
    await expect(target.transport.call("companion_info")).resolves.toBe("answer")
    expect(call).toHaveBeenCalledTimes(1)
    target.close()
    expect(destroy).not.toHaveBeenCalled()
  })

  it("hands a console's connection to the Host when this desktop starts driving it", async () => {
    useRemoteHostStore.setState((state) => ({
      hosts: state.hosts.map((host) => ({ ...host, config: { ...host.config, ...credential } })),
    }))
    const console = await openRemoteHostTarget("local-row")
    const opened = jest.spyOn(CompanionTransport.prototype, "destroy")
    try {
      useRemoteHostStore.getState().activateHost("local-row")
      const again = await openRemoteHostTarget("local-row", { createTransport: jest.fn() })
      again.close()
      console.close()
      // Both consoles are gone; the connection now belongs to the active route.
      expect(opened).not.toHaveBeenCalled()
      useRemoteHostStore.getState().deactivate()
      expect(opened).toHaveBeenCalledTimes(1)
    } finally {
      opened.mockRestore()
    }
  })
})

describe("the /pair Host this app is connected to", () => {
  const appTransport: Transport = { call: jest.fn(), subscribe: jest.fn(() => () => undefined) }
  const liveConfig: CompanionConfig = {
    targetId: "box",
    baseUrl: "https://127.0.0.1:27890",
    deviceId: "phone-device",
    deviceKeyThumbprint: "thumb",
    serverVersion: "0.1.0",
    devicePrivateKeyJwk: { kty: "EC", d: "secret" },
    signalingPrivateKeyJwk: { kty: "EC", d: "signing-secret" },
    serviceToken: "service",
  }
  const record = {
    hostId: "box",
    accountNamespace: "acct",
    label: "Cognia云主机",
    createdAt: 42,
  }
  const paired = (over: Partial<PairedHostTargetDeps> = {}): PairedHostTargetDeps => ({
    activeTarget: () => ({ accountId: "acct", targetId: "box" }),
    loadRecord: async () => record as never,
    loadConfig: () => liveConfig,
    transport: () => appTransport,
    ...over,
  })

  it("reads the Host id out of a companion ref, and nothing else", () => {
    expect(pairedHostIdOf("companion:box")).toBe("box")
    expect(pairedHostIdOf("companion:")).toBeNull()
    expect(pairedHostIdOf("local-row")).toBeNull()
  })

  it("guards the paired connection and keeps private keys out of its public record", async () => {
    const target = await openRemoteHostTarget("companion:box", { paired: paired() })
    expect(target.transport).not.toBe(appTransport)
    await target.transport.call("task_workspace_get_patch_set", { runId: "old" })
    expect(appTransport.call).toHaveBeenCalledWith(
      "task_workspace_get_patch_set",
      { runId: "old" },
      undefined
    )
    expect(target.host).toMatchObject({
      id: "companion:box",
      label: "Cognia云主机",
      addedAt: 42,
      connectionState: "ready",
      config: { deviceId: "phone-device", targetId: "box" },
    })
    for (const secret of [
      "devicePrivateKeyJwk",
      "signalingPrivateKeyJwk",
      "signalingPrivateKey",
      "serviceToken",
    ]) {
      expect(target.host.config).not.toHaveProperty(secret)
    }
    target.close()
    // The store path's transports are destroyed on close; this one is the app's.
    expect(appTransport).not.toHaveProperty("destroy")
  })

  it.each(["target", "generation", "device"])(
    "refuses a %s switch while the paired record is loading",
    async (change) => {
      let active = { accountId: "acct", targetId: "box", routingGeneration: 1 }
      let config = { ...liveConfig }
      await expect(
        openRemoteHostTarget("companion:box", {
          paired: paired({
            activeTarget: () => active,
            loadConfig: () => config,
            loadRecord: async () => {
              if (change === "target") active = { ...active, targetId: "desk" }
              if (change === "generation") active = { ...active, routingGeneration: 2 }
              if (change === "device") config = { ...config, deviceId: "new-device" }
              return record as never
            },
          }),
        })
      ).rejects.toThrow("connection changed")
    }
  )

  it("shares the app's own connection and gives its share back when the route changes", async () => {
    const previous = transportInstance.transport
    const config = { ...liveConfig, accountId: "account-a", rendezvousId: "room" }
    __setCompanionConfigCacheForTests(config)
    setActiveRuntimeTargetContext("account-a", "box", 1)
    const app = new CompanionTransport()
    const call = jest.spyOn(app, "call").mockResolvedValue("answer")
    const stop = jest.fn()
    const subscribe = jest.spyOn(app, "subscribe").mockReturnValue(stop)
    transportInstance.setTransport(app)
    const createTransport = jest.fn()
    const open = () =>
      openRemoteHostTarget("companion:box", {
        createTransport,
        paired: { loadRecord: async () => record as never },
      })
    try {
      // A second relay session for this device would close the app's own one.
      const [first, second] = await Promise.all([open(), open()])
      expect(createTransport).not.toHaveBeenCalled()
      await expect(first.transport.call("host_secret_list")).resolves.toBe("answer")
      await expect(second.transport.call("bot_console_read")).resolves.toBe("answer")
      expect(call).toHaveBeenCalledTimes(2)
      first.transport.subscribe("host://changed", jest.fn())
      expect(subscribe).toHaveBeenCalledTimes(1)

      second.close()
      expect(app.matchesPairing(config)).toBe(true)
      setActiveRuntimeTargetContext("account-a", "desk", 2)
      expect(stop).toHaveBeenCalledTimes(1)
      await expect(first.transport.call("host_secret_list")).rejects.toThrow("connection changed")
      // Nothing holds the old Host's connection any more, so the route can end it.
      transportInstance.setTransport(previous)
      expect(app.matchesPairing(config)).toBe(false)
      first.close()
    } finally {
      transportInstance.setTransport(previous)
      __setCompanionConfigCacheForTests(null)
      clearActiveRuntimeTargetContext()
    }
  })

  it("does not send to a same-account replacement Host after opening the paired target", async () => {
    let active = { accountId: "acct", targetId: "box", routingGeneration: 1 }
    const pinnedCall = jest.fn()
    const target = await openRemoteHostTarget("companion:box", {
      paired: paired({
        activeTarget: () => active,
        transport: () => ({ call: pinnedCall, subscribe: jest.fn() }),
      }),
    })
    active = { ...active, targetId: "desk", routingGeneration: 2 }
    await expect(target.transport.call("task_workspace_undo", {})).rejects.toThrow(
      "connection changed"
    )
    expect(pinnedCall).not.toHaveBeenCalled()
  })

  it("refuses a /pair Host the app is not connected to, or one no longer paired", async () => {
    await expect(openRemoteHostTarget("companion:other", { paired: paired() })).rejects.toThrow(
      "not the Host this app is connected to"
    )
    await expect(
      openRemoteHostTarget("companion:box", {
        paired: paired({ loadConfig: () => ({ ...liveConfig, targetId: "elsewhere" }) }),
      })
    ).rejects.toThrow("not the Host this app is connected to")
    await expect(
      openRemoteHostTarget("companion:box", { paired: paired({ activeTarget: () => null }) })
    ).rejects.toThrow("not the Host this app is connected to")
    await expect(
      openRemoteHostTarget("companion:box", { paired: paired({ loadRecord: async () => null }) })
    ).rejects.toThrow("not paired")
  })

  it("is current only while the app is still connected to it with the same pairing", () => {
    expect(isPairedHostTargetCurrent("box", "phone-device", paired())).toBe(true)
    expect(isPairedHostTargetCurrent("box", undefined, paired())).toBe(true)
    expect(isPairedHostTargetCurrent("box", "old-device", paired())).toBe(false)
    expect(
      isPairedHostTargetCurrent(
        "box",
        "phone-device",
        paired({ activeTarget: () => ({ accountId: "acct", targetId: "desk" }) })
      )
    ).toBe(false)
  })

  it("retains a run connection across route changes and refuses a replaced pairing", async () => {
    let active = { accountId: "acct", targetId: "box", routingGeneration: 1 }
    let config = { ...liveConfig }
    let currentRecord = { ...record, deviceId: liveConfig.deviceId }
    const call = jest.fn(async () => ({ cancelled: true }))
    const destroy = jest.fn()
    let emit: ((payload: unknown) => void) | undefined
    const createTransport = jest.fn((_provider: () => CompanionConfig) => ({
      call: call as Transport["call"],
      subscribe: <T>(_topic: string, handler: (payload: T) => void) => {
        emit = handler as (payload: unknown) => void
        return () => undefined
      },
      destroy,
    }))
    const target = await openRemoteHostTarget("companion:box", {
      mode: "retained-run",
      createTransport,
      paired: paired({
        activeTarget: () => active,
        loadConfig: () => config,
        loadRecord: async () => currentRecord as never,
      }),
    })
    const received = jest.fn()
    target.transport.subscribe("external-agent://session-event", received)
    active = { ...active, targetId: "desk", routingGeneration: 2 }
    config = { ...liveConfig, targetId: "desk", deviceId: "desk-device" }
    emit?.({ seq: 1 })
    expect(received).toHaveBeenCalledWith({ seq: 1 })
    await target.transport.call("external_agent_cancel_run", {})
    await target.transport.call("external_agent_resolve_decision", { decision: "allow" })
    expect(call).toHaveBeenCalledTimes(2)
    // The fixed config is stamped with the local profile the channel opened for.
    expect(createTransport.mock.calls[0][0]()).toMatchObject({
      accountId: "acct",
      targetId: "box",
      deviceId: "phone-device",
    })
    currentRecord = { ...currentRecord, deviceId: "replacement" }
    await expect(target.transport.call("external_agent_cancel_run", {})).rejects.toThrow(
      "connection changed"
    )
    emit?.({ seq: 2 })
    expect(received).toHaveBeenCalledTimes(1)
    target.close()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it("reads the pairing under the opening account and refuses a config bound to another one", async () => {
    const loadRecord = jest.fn(async () => ({ ...record, deviceId: liveConfig.deviceId }) as never)
    const createTransport = jest.fn(() => ({
      call: jest.fn(),
      subscribe: jest.fn(),
      destroy: jest.fn(),
    }))
    const target = await openRemoteHostTarget("companion:box", {
      mode: "retained-run",
      createTransport,
      paired: paired({
        activeTarget: () => ({ accountId: "acct", targetId: "box", routingGeneration: 1 }),
        loadConfig: () => ({ ...liveConfig, accountId: "acct" }),
        loadRecord,
      }),
    })
    // The opening lookup and the retained pairing check both use the captured account.
    expect(loadRecord.mock.calls).toEqual([
      ["acct", "box"],
      ["acct", "box"],
    ])
    target.close()

    createTransport.mockClear()
    await expect(
      openRemoteHostTarget("companion:box", {
        mode: "retained-run",
        createTransport,
        paired: paired({
          activeTarget: () => ({ accountId: "acct", targetId: "box", routingGeneration: 1 }),
          loadConfig: () => ({ ...liveConfig, accountId: "other-acct" }),
          loadRecord,
        }),
      })
    ).rejects.toThrow("connection changed")
    expect(createTransport).not.toHaveBeenCalled()
  })

  it("does not refresh a retained endpoint for a replaced device and invalidates its authority", async () => {
    const config = { ...liveConfig, accountId: "acct" }
    __setCompanionConfigCacheForTests(config)
    __setCompanionStorageForTests({
      load: async () => config,
      save: async () => undefined,
      clear: async () => undefined,
    })
    let retainedConfig!: () => CompanionConfig
    const destroy = jest.fn()
    const target = await openRemoteHostTarget("companion:box", {
      mode: "retained-run",
      paired: paired({ loadConfig: loadCompanionConfig }),
      createTransport: (provider) => {
        retainedConfig = provider
        return { call: jest.fn(), subscribe: jest.fn(), destroy }
      },
    })
    try {
      const replacement = { ...config, deviceId: "replacement-device" }
      __setCompanionConfigCacheForTests(replacement)
      await updateCompanionConfigMetadata(replacement, { baseUrl: "https://replacement.example" })
      expect(retainedConfig()).toMatchObject({ baseUrl: config.baseUrl, deviceId: config.deviceId })
      expect(() => target.assertCurrent?.()).toThrow("connection changed")
      expect(destroy).toHaveBeenCalledTimes(1)
    } finally {
      target.close()
      __setCompanionConfigCacheForTests(null)
      __setCompanionStorageForTests(null)
    }
  })

  it.each(["switch", "lock"])(
    "permanently invalidates retained authority after account %s",
    async (kind) => {
      setActiveRuntimeTargetContext("account-a", "box", 1)
      const call = jest.fn(async () => undefined)
      const destroy = jest.fn()
      let emit: ((payload: unknown) => void) | undefined
      const target = await openRemoteHostTarget("companion:box", {
        mode: "retained-run",
        paired: paired({ activeTarget: undefined }),
        createTransport: () => ({
          call: call as Transport["call"],
          destroy,
          subscribe: <T>(_topic: string, handler: (payload: T) => void) => {
            emit = handler as (payload: unknown) => void
            return () => undefined
          },
        }),
      })
      const received = jest.fn()
      target.transport.subscribe("external-agent://session-event", received)
      if (kind === "switch") {
        setActiveRuntimeTargetContext("other-acct", "box", 2)
        setActiveRuntimeTargetContext("account-a", "box", 3)
      } else bumpPerformanceSecurityGeneration("account-a", "account-locked")
      expect(destroy).toHaveBeenCalledTimes(1)
      emit?.({ terminal: "completed" })
      expect(received).not.toHaveBeenCalled()
      await expect(target.transport.call("external_agent_cancel_run", {})).rejects.toThrow()
      expect(call).not.toHaveBeenCalled()
      target.close()
      clearActiveRuntimeTargetContext()
    }
  )

  it("forwards native remote desktop stream capabilities on paired companion targets (C16)", async () => {
    const getActiveTier = jest.fn(() => "ws-lan")
    const remoteDesktopRoute = jest.fn(async () => "socket")
    const remoteDesktopSocketUrl = jest.fn(() => "wss://host.local/ws/remote-desktop/s1")
    const openRfbDataChannel = jest.fn(async () => ({ label: "cognia.rfb" }))
    const mockTransport = {
      call: jest.fn(async () => undefined) as Transport["call"],
      subscribe: () => () => undefined,
      getActiveTier,
      remoteDesktopRoute,
      remoteDesktopSocketUrl,
      openRfbDataChannel,
    } as unknown as Transport
    const target = await openRemoteHostTarget("companion:box", {
      paired: { ...paired(), transport: () => mockTransport },
    })
    const forwarded = target.transport as Transport & {
      getActiveTier?: () => string
      remoteDesktopRoute?: () => Promise<string>
      remoteDesktopSocketUrl?: (sessionId: string) => string
      openRfbDataChannel?: () => Promise<unknown>
    }
    expect(forwarded.getActiveTier?.()).toBe("ws-lan")
    await expect(forwarded.remoteDesktopRoute?.()).resolves.toBe("socket")
    expect(forwarded.remoteDesktopSocketUrl?.("s1")).toBe("wss://host.local/ws/remote-desktop/s1")
    await expect(forwarded.openRfbDataChannel?.()).resolves.toEqual({ label: "cognia.rfb" })
    target.close()
    expect(() => forwarded.getActiveTier?.()).toThrow()
  })
})
