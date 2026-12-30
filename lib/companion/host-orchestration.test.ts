/** @jest-environment jsdom */

import { AccountScopeChangedError } from "@/lib/accounts/active-account-id"
import { bumpAccountEpoch } from "@/lib/accounts/switch-barrier"
import { useAccountStore } from "@/stores/account/account-store"
import {
  createCredentialBook,
  emptyHostBook,
  type CompanionHostCredential,
  type CompanionCredentialBook,
  type CompanionHostRecord,
} from "./credential-book"
import type { RuntimeTargetRecord } from "@/lib/runtime/target-registry"
import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import {
  registerRuntimeTargetTransitionParticipant,
  registerRuntimeTargetCleanup,
  registerRuntimeTargetSubscriptionStopper,
  runRuntimeTargetTransitionPhase,
} from "@/lib/runtime/runtime-target-lifecycle"
import {
  ACCOUNT_WRITE_FLUSH_TIMEOUT_MS,
  registerPendingAccountWriteFlusher,
} from "@/lib/accounts/pending-write-flush"
import {
  COMPANION_HOST_LABEL_EVENT,
  pairAndActivateCompanionHost,
  renameCompanionHost,
  subscribeCompanionHostLabels,
  switchCompanionHost,
  type HostOrchestrationDependencies,
} from "./host-orchestration"

const accountId = "local_acct_a"

function host(hostId: string): CompanionHostRecord {
  return {
    hostId,
    accountNamespace: accountId,
    label: `Host ${hostId}`,
    endpoints: { baseUrl: `https://${hostId}.local:7890` },
    tlsPin: `pin-${hostId}`,
    cursorNamespace: `${accountId}:${hostId}`,
    deviceId: `device-${hostId}`,
    deviceKeyThumbprint: `thumb-${hostId}`,
    serverVersion: "1.0.0",
    connection: {
      status: "online",
      generation: 1,
      lastOkAt: 1,
      lastErrorAt: null,
      lastError: null,
    },
    createdAt: 1,
    updatedAt: 1,
  }
}

function target(hostId: string): RuntimeTargetRecord {
  return {
    accountId,
    id: hostId,
    kind: "companion",
    hostKind: "desktop",
    label: `Host ${hostId}`,
    baseUrl: `https://${hostId}.local:7890`,
    deviceId: `device-${hostId}`,
    serverVersion: "1.0.0",
    credentialRef: `credential-${hostId}`,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
}

function harness(options: { failReload?: boolean; failRollback?: boolean } = {}) {
  const order: string[] = []
  let activeHost = host("host-a")
  let activeTarget = target("host-a")
  let reloadCount = 0
  const hosts = new Map([
    ["host-a", host("host-a")],
    ["host-b", host("host-b")],
  ])
  const targets = new Map([
    ["host-a", target("host-a")],
    ["host-b", target("host-b")],
  ])
  const book = {
    list: async () => [...hosts.values()],
    get: async ({ hostId }: { hostId: string }) => hosts.get(hostId) ?? null,
    getActive: async () => activeHost,
    setActive: async ({ hostId }: { hostId: string }) => {
      order.push(`book:${hostId}`)
      activeHost = hosts.get(hostId)!
    },
    clearActive: jest.fn(),
    loadCredential: async ({ hostId }: { hostId: string }) => {
      order.push(`credential:${hostId}`)
      return { devicePrivateKeyJwk: { kty: "EC", d: `secret-${hostId}` } }
    },
  } as unknown as CompanionCredentialBook
  const dependencies: HostOrchestrationDependencies = {
    book,
    registry: {
      getActiveTarget: async () => activeTarget,
      listTargets: async () => [...targets.values()],
      upsertCompanionTarget: async (input) => {
        const row = target(input.id)
        targets.set(input.id, row)
        return row
      },
      activateTarget: async (_accountId, hostId) => {
        order.push(`registry:${hostId}`)
        if (options.failRollback && hostId === "host-a") throw new Error("rollback registry failed")
        activeTarget = targets.get(hostId)!
        return activeTarget
      },
      deleteTarget: async (_accountId, targetId) => {
        order.push(`registry:delete:${targetId}`)
        if (activeTarget.id === targetId) {
          throw new Error("The active runtime target must be switched before it can be removed.")
        }
        targets.delete(targetId)
      },
      deleteActiveTarget: async (_accountId, targetId) => {
        order.push(`registry:delete-active:${targetId}`)
        if (activeTarget.id !== targetId) {
          throw new Error(`Runtime target ${targetId} is not the active runtime target.`)
        }
        targets.delete(targetId)
      },
    },
    runPhase: async (phase) => {
      order.push(`phase:${phase}`)
    },
    readMobileMode: async () => "paired",
    rebindHandoffs: async (id) => {
      order.push(`handoffs:${id}`)
    },
    activateDatabase: (_accountId, hostId) => order.push(`database:${hostId}`),
    setContext: (_accountId, hostId) => order.push(`context:${hostId}`),
    reloadTransport: async () => {
      reloadCount += 1
      order.push(`reload:${activeTarget.id}`)
      if (options.failReload && reloadCount === 1) throw new Error("reload failed")
      const record = hosts.get(activeTarget.id)!
      return {
        targetId: record.hostId,
        accountId,
        baseUrl: record.endpoints.baseUrl,
        deviceId: record.deviceId,
        devicePrivateKeyJwk: { kty: "EC", d: `secret-${record.hostId}` },
        deviceKeyThumbprint: record.deviceKeyThumbprint,
        serverVersion: record.serverVersion,
      }
    },
    negotiateHost: async (_config, record) => {
      order.push(`manifest:${record.hostId}`)
      return { compatible: true, operations: ["agent_send"], grants: ["claude.chat"] }
    },
    authoritativeSync: async () => {
      order.push(`sync:${activeTarget.id}`)
    },
    rebindHostServices: async (record, platform) => {
      order.push(`rebind:${record.hostId}`)
      dependencies.publishSnapshot({
        target: { id: record.hostId, platform, kind: "companion", hostKind: "desktop" },
        vaultState: "unlocked",
        connectionState: "online",
      })
    },
    publishSnapshot: (snapshot) =>
      order.push(`snapshot:${snapshot.target?.id}:${snapshot.connectionState}`),
    enterOffline: async () => {
      order.push("offline")
    },
  }
  return { dependencies, order, targets, activeTargetId: () => activeTarget.id }
}

function firstPairInput() {
  const record = host("host-c")
  return {
    accountId,
    platform: "mobile" as const,
    config: {
      targetId: record.hostId,
      accountId,
      baseUrl: record.endpoints.baseUrl,
      deviceId: record.deviceId,
      devicePrivateKeyJwk: { kty: "EC", d: "device-c" },
      deviceKeyThumbprint: record.deviceKeyThumbprint,
      serverVersion: record.serverVersion,
    },
  }
}

function emptyBook() {
  let records = emptyHostBook()
  let stored: CompanionHostCredential | null = null
  return createCredentialBook({
    records: {
      read: async () => records,
      write: async (next) => {
        records = next
      },
    },
    credentials: {
      load: async () => stored,
      save: async (_, value) => {
        stored = value
      },
      remove: async () => {
        stored = null
      },
    },
  })
}

it.each(["pair", "switch"])(
  "rejects a queued %s before reading the reopened profile",
  async (operation) => {
    const { dependencies, order } = harness()
    const readMode = jest.fn(dependencies.readMobileMode)
    dependencies.readMobileMode = readMode
    dependencies.book = emptyBook()
    const request =
      operation === "pair"
        ? pairAndActivateCompanionHost(firstPairInput(), dependencies)
        : switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)
    bumpAccountEpoch()
    await expect(request).rejects.toBeInstanceOf(AccountScopeChangedError)
    expect(readMode).not.toHaveBeenCalled()
    expect(await dependencies.book.list(accountId)).toEqual([])
    expect(order).toEqual([])
  }
)

it("rejects an old account id even when the request was queued after the switch", async () => {
  const { dependencies, order } = harness()
  const original = useAccountStore.getState()
  try {
    useAccountStore.setState({ activeAccountId: "other", unlockedAccountId: "other" })
    await expect(
      switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
    ).rejects.toBeInstanceOf(AccountScopeChangedError)
    expect(order).toEqual([])
  } finally {
    useAccountStore.setState(original)
  }
})

it("does not stop the next profile when a release participant outlives the switch", async () => {
  const { dependencies, order } = harness()
  const stop = jest.fn()
  const detach = registerRuntimeTargetSubscriptionStopper(stop)
  const dispose = registerRuntimeTargetTransitionParticipant({
    id: "late-host-release",
    phase: "release-subscriptions",
    priority: 1,
    run: async () => {
      bumpAccountEpoch()
    },
  })
  dependencies.runPhase = runRuntimeTargetTransitionPhase
  try {
    await expect(
      switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)
    ).rejects.toBeInstanceOf(AccountScopeChangedError)
    expect(stop).not.toHaveBeenCalled()
    expect(order.some((event) => event.startsWith("database:"))).toBe(false)
  } finally {
    dispose()
    detach()
  }
})

it("does not release the new account's subscriptions on a late target list", async () => {
  const { dependencies, order } = harness()
  const list = dependencies.registry.listTargets
  dependencies.registry.listTargets = async (id) => {
    const rows = await list(id)
    bumpAccountEpoch()
    return rows
  }
  await expect(
    switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
  ).rejects.toBeInstanceOf(AccountScopeChangedError)
  expect(order).toEqual(["credential:host-b"])
})

it.each(["target", "negotiation", "bind", "rollback"])(
  "keeps late %s work out of the new profile, including offline and cleanup",
  async (phase) => {
    const { dependencies, order, activeTargetId } = harness({ failReload: phase === "rollback" })
    const stop = jest.fn()
    const detach = registerRuntimeTargetSubscriptionStopper(stop)
    const activate = dependencies.registry.activateTarget
    dependencies.registry.activateTarget = async (id, targetId) => {
      const row = await activate(id, targetId)
      if (
        (phase === "target" && targetId === "host-b") ||
        (phase === "rollback" && targetId === "host-a")
      ) {
        bumpAccountEpoch()
        order.push("locked")
      }
      return row
    }
    if (phase === "negotiation")
      dependencies.negotiateHost = async () => {
        bumpAccountEpoch()
        order.push("locked")
        return { compatible: true, operations: ["agent_send"], grants: ["claude.chat"] }
      }
    if (phase === "bind")
      dependencies.rebindHostServices = async () => {
        bumpAccountEpoch()
        order.push("locked")
        throw new Error("binding was interrupted")
      }
    try {
      await expect(
        switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)
      ).rejects.toBeInstanceOf(AccountScopeChangedError)
      expect(stop).not.toHaveBeenCalled()
      expect(order).toContain("locked")
      expect(
        order.slice(order.indexOf("locked") + 1).filter((e) => !/^(book|registry):/.test(e))
      ).toEqual([])
      expect(activeTargetId()).toBe("host-a")
      expect(await dependencies.book.getActive(accountId)).toEqual(host("host-a"))
    } finally {
      detach()
    }
  }
)

it("removes the sole failed standalone pairing before restoring the handoff listener", async () => {
  const { dependencies, targets } = harness()
  const book = emptyBook()
  dependencies.book = book
  dependencies.readMobileMode = async () => "standalone"
  const reloaded: (string | null)[] = []
  const receivers: (string | null)[] = []
  const input = firstPairInput()
  dependencies.reloadTransport = async () => {
    const selected = await book.getActive(accountId)
    reloaded.push(selected?.hostId ?? null)
    return selected ? input.config : null
  }
  dependencies.rebindHandoffs = async () => {
    receivers.push(reloaded[reloaded.length - 1])
    if (receivers.length === 1) throw new Error("handoff unavailable")
  }
  await expect(pairAndActivateCompanionHost(input, dependencies)).rejects.toThrow(
    "handoff unavailable"
  )
  expect(reloaded).toEqual(["host-c", null])
  expect(receivers).toEqual(["host-c", null])
  expect(await book.getActive(accountId)).toBeNull()
  expect(targets.has("host-c")).toBe(false)
})

it.each(["activate", "rollback", "offline"])(
  "flushes before database teardown during %s",
  async (mode) => {
    const { dependencies, order } = harness({
      failReload: mode !== "activate",
      failRollback: mode === "offline",
    })
    const dispose = registerPendingAccountWriteFlusher(async () => {
      order.push("flush:start")
      await Promise.resolve()
      order.push("flush:end")
    })
    try {
      const switching = switchCompanionHost(
        { accountId, hostId: "host-b", platform: "mobile" },
        dependencies
      )
      if (mode === "activate") await switching
      else
        await expect(switching).rejects.toThrow(
          mode === "rollback" ? "reload failed" : "rollback was incomplete"
        )
      expect(order.filter((event) => /^(flush:|database:|offline$)/.test(event))).toEqual([
        "flush:start",
        "flush:end",
        "database:host-b",
        ...(mode === "rollback" ? ["flush:start", "flush:end"] : []),
        ...(mode === "rollback" ? ["database:host-a"] : []),
        ...(mode === "offline" ? ["flush:start", "flush:end", "offline"] : []),
      ])
    } finally {
      dispose()
    }
  }
)

it.each(["throws", "hangs"])(
  "still enters offline and reports an offline flusher that %s",
  async (mode) => {
    jest.useFakeTimers()
    const { dependencies, order } = harness({ failReload: true, failRollback: true })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let calls = 0
    const dispose = registerPendingAccountWriteFlusher(async () => {
      if (++calls === 1) return
      entered()
      if (mode === "throws") throw new Error("write failed")
      await new Promise<void>(() => {})
    })
    try {
      const failed = switchCompanionHost(
        { accountId, hostId: "host-b", platform: "mobile" },
        dependencies
      ).catch((error: AggregateError) => error)
      await started
      if (mode === "hangs") await jest.advanceTimersByTimeAsync(ACCOUNT_WRITE_FLUSH_TIMEOUT_MS)
      const error = await failed
      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors.map((failure: Error) => failure.message)).toEqual([
        "reload failed",
        "rollback registry failed",
        mode === "throws" ? "write failed" : "Pending account writes timed out.",
      ])
      expect(order.at(-1)).toBe("offline")
    } finally {
      dispose()
      jest.useRealTimers()
    }
  }
)

it.each(["force", "rollback"])("keeps the Host unpublished until %s settles", async (mode) => {
  const { getSettledRuntimeTargetRevision } = await import("@/lib/runtime/runtime-target-lifecycle")
  const { dependencies } = harness({ failReload: mode === "rollback" })
  const before = getSettledRuntimeTargetRevision()!
  const changes: [string, number | null][] = []
  dependencies.setContext = (_, id) => changes.push([id, getSettledRuntimeTargetRevision()])
  const switching = switchCompanionHost(
    { accountId, hostId: mode === "force" ? "host-a" : "host-b", force: true, platform: "mobile" },
    dependencies
  )
  if (mode === "force") await switching
  else await expect(switching).rejects.toThrow("reload failed")
  expect(changes).toEqual(
    mode === "force"
      ? [["host-a", null]]
      : [
          ["host-b", null],
          ["host-a", null],
        ]
  )
  expect(getSettledRuntimeTargetRevision()).toBe(before + 1)
})

it.each(["activate", "rollback", "restore"])(
  "binds a workspace-only Host without reading its mirrors during %s",
  async (path) => {
    const { dependencies, order } = harness({ failReload: path === "rollback" })
    dependencies.negotiateHost = async () => ({ compatible: true, operations: [], grants: [] })
    if (path === "restore") {
      const previous = host("host-a")
      dependencies.book = {
        ...dependencies.book,
        upsert: async () => previous,
        saveCredential: jest.fn().mockRejectedValueOnce(new Error("save failed")),
      }
      await expect(
        pairAndActivateCompanionHost(
          {
            accountId,
            platform: "mobile",
            config: {
              targetId: previous.hostId,
              accountId,
              baseUrl: previous.endpoints.baseUrl,
              deviceId: "new-device",
              devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
              deviceKeyThumbprint: "new-thumb",
              serverVersion: previous.serverVersion,
            },
          },
          dependencies
        )
      ).rejects.toThrow("save failed")
    } else {
      const switching = switchCompanionHost(
        { accountId, hostId: "host-b", platform: "web" },
        dependencies
      )
      if (path === "rollback") await expect(switching).rejects.toThrow("reload failed")
      else await switching
    }
    const id = path === "activate" ? "host-b" : "host-a"
    expect(order).toContain(`rebind:${id}`)
    expect(order.filter((event) => event.startsWith("sync:"))).toEqual([])
    expect(order).not.toContain("offline")
  }
)

it.each([
  ["web", "online", "activate"],
  ["mobile", "offline", "activate"],
  ["mobile", "connecting", "rollback"],
] as const)(
  "keeps the %s provider's newer %s snapshot during %s",
  async (platform, state, path) => {
    const { dependencies, order } = harness({ failReload: path === "rollback" })
    const published: RuntimeSnapshot[] = []
    const live: RuntimeSnapshot = {
      target: {
        id: path === "activate" ? "host-b" : "host-a",
        kind: "companion",
        hostKind: "desktop",
        platform,
      },
      vaultState: "unlocked",
      connectionState: state,
      host:
        state === "connecting"
          ? undefined
          : { compatible: state === "online", operations: [], grants: [] },
    }
    dependencies.publishSnapshot = (snapshot) => published.push(snapshot)
    dependencies.rebindHostServices = async (record) => {
      expect(order.at(-1)).toBe(`sync:${record.hostId}`)
      dependencies.publishSnapshot(live)
    }
    const switching = switchCompanionHost({ accountId, hostId: "host-b", platform }, dependencies)
    if (path === "rollback") await expect(switching).rejects.toThrow("reload failed")
    else await switching
    expect(published.at(-2)).toMatchObject({ target: live.target, connectionState: "connecting" })
    expect(published.at(-1)).toBe(live)
  }
)

it.each(["companion", "standalone"] as const)(
  "retires a failed Web binding before restoring the previous %s database",
  async (kind) => {
    const { dependencies, order, targets } = harness()
    if (kind === "standalone") {
      const local = { ...target("web-standalone"), kind }
      targets.set(local.id, local)
      dependencies.registry.getActiveTarget = async () => local
      const reload = dependencies.reloadTransport
      dependencies.reloadTransport = async () =>
        order.includes("database:web-standalone") ? null : reload()
    }
    dependencies.runPhase = runRuntimeTargetTransitionPhase
    const bind = dependencies.rebindHostServices
    let detach = () => {}
    dependencies.rebindHostServices = async (record, platform) => {
      if (record.hostId === "host-a") return bind(record, platform)
      detach = registerRuntimeTargetSubscriptionStopper(async () => {
        await Promise.resolve()
        order.push("stop:host-b")
      })
      throw new Error("restart timed out")
    }
    try {
      await expect(
        switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
      ).rejects.toThrow("restart timed out")
      const prior = kind === "standalone" ? "web-standalone" : "host-a"
      expect(order.filter((step) => step === "stop:host-b")).toHaveLength(1)
      expect(order.indexOf("stop:host-b")).toBeLessThan(order.indexOf(`database:${prior}`))
      expect(order.at(-1)).toBe(`snapshot:${prior}:online`)
    } finally {
      detach()
    }
  }
)

it("restores the active Host if another owner fails while releasing subscriptions", async () => {
  const { dependencies, order } = harness()
  dependencies.runPhase = runRuntimeTargetTransitionPhase
  const stop = jest.fn()
  const unregister = registerRuntimeTargetSubscriptionStopper(stop)
  const dispose = registerRuntimeTargetCleanup(() => {
    throw new Error("other cleanup failed")
  })
  try {
    await expect(
      switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
    ).rejects.toThrow("other cleanup failed")
    expect(stop).toHaveBeenCalledTimes(1)
    expect(order).not.toContain("database:host-b")
    expect(order.filter((event) => event === "rebind:host-a")).toHaveLength(1)
    expect(order.at(-1)).toBe("snapshot:host-a:online")
  } finally {
    unregister()
    dispose()
  }
})

it.each(["web", "mobile"] as const)(
  "preserves the standalone %s target after a retained pairing fails before activation",
  async (platform) => {
    const { dependencies, order } = harness()
    const previous = host("host-a")
    if (platform === "mobile") dependencies.readMobileMode = async () => "standalone"
    else
      dependencies.registry.getActiveTarget = async () => ({
        ...target("web-standalone"),
        kind: "standalone",
      })
    dependencies.book = {
      ...dependencies.book,
      upsert: async () => previous,
      saveCredential: jest.fn().mockRejectedValueOnce(new Error("save failed")),
    }
    dependencies.reloadTransport = jest.fn(async () => null)
    await expect(
      pairAndActivateCompanionHost(
        {
          accountId,
          platform,
          config: {
            targetId: previous.hostId,
            accountId,
            baseUrl: previous.endpoints.baseUrl,
            deviceId: "new-device",
            devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
            deviceKeyThumbprint: "new-thumb",
            serverVersion: previous.serverVersion,
          },
        },
        dependencies
      )
    ).rejects.toThrow("save failed")
    expect(dependencies.reloadTransport).not.toHaveBeenCalled()
    expect(order).not.toContain("offline")
    expect(order.filter((event) => /^(snapshot|rebind|sync|database):/.test(event))).toEqual([])
  }
)

it.each([true, false])(
  "changes only the standalone phone's handoff pairing (success %s)",
  async (ok) => {
    const { dependencies, order, activeTargetId } = harness()
    dependencies.readMobileMode = async () => "standalone"
    dependencies.reloadTransport = async () => {
      const current = (await dependencies.book.getActive(accountId))!
      if (!ok && current.hostId === "host-b") throw new Error("unreachable")
      return {
        targetId: current.hostId,
        accountId,
        deviceId: current.deviceId,
        baseUrl: current.endpoints.baseUrl,
        devicePrivateKeyJwk: { kty: "EC", d: "fixture" },
        deviceKeyThumbprint: current.deviceKeyThumbprint,
        serverVersion: current.serverVersion,
      }
    }
    const switching = switchCompanionHost(
      { accountId, hostId: "host-b", platform: "mobile" },
      dependencies
    )
    if (ok) await switching
    else await expect(switching).rejects.toThrow("unreachable")
    expect((await dependencies.book.getActive(accountId))?.hostId).toBe(ok ? "host-b" : "host-a")
    expect(order.filter((event) => event.startsWith("handoffs:"))).toEqual([
      `handoffs:${accountId}`,
    ])
    expect(activeTargetId()).toBe("host-a")
    expect(
      order.filter((event) =>
        /^(database|registry|snapshot|sync|rebind|context|phase):/.test(event)
      )
    ).toEqual([])
  }
)

it("carries the source phone's paired mode into the new binding", async () => {
  const { dependencies } = harness()
  const rebind = jest.fn(dependencies.rebindHostServices)
  dependencies.rebindHostServices = rebind
  await switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)
  expect(rebind).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-b" }), "mobile", {
    accountId,
    mode: "paired",
  })
})

it("keeps the pre-replay sync when a legacy Host omits grants", async () => {
  const { dependencies, order } = harness()
  dependencies.negotiateHost = async () => ({ compatible: true, operations: [] })
  await switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
  expect(order.filter((event) => /^(sync|rebind):/.test(event))).toEqual([
    "sync:host-b",
    "rebind:host-b",
  ])
})

it("switches in the required quiesce, teardown, activation, sync, bind, publish order", async () => {
  const { dependencies, order } = harness()

  await switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)

  expect(order).toEqual([
    "credential:host-b",
    "phase:finalize-captures",
    "phase:release-subscriptions",
    "book:host-b",
    "registry:host-b",
    "database:host-b",
    "context:host-b",
    "snapshot:host-b:connecting",
    "reload:host-b",
    "manifest:host-b",
    "sync:host-b",
    "rebind:host-b",
    "snapshot:host-b:online",
  ])
})

it("restores pointer, database, context, transport, manifest, and bindings after failure", async () => {
  const { dependencies, order } = harness({ failReload: true })

  await expect(
    switchCompanionHost({ accountId, hostId: "host-b", platform: "web" }, dependencies)
  ).rejects.toThrow("reload failed")

  expect(order).toEqual(
    expect.arrayContaining([
      "book:host-a",
      "registry:host-a",
      "database:host-a",
      "context:host-a",
      "reload:host-a",
      "manifest:host-a",
      "sync:host-a",
      "rebind:host-a",
      "snapshot:host-a:online",
    ])
  )
  expect(order).not.toContain("offline")
})

it("fails closed with the activation and rollback errors when rollback is incomplete", async () => {
  const { dependencies, order } = harness({ failReload: true, failRollback: true })

  const failure = await switchCompanionHost(
    { accountId, hostId: "host-b", platform: "mobile" },
    dependencies
  ).catch((error) => error)

  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors).toHaveLength(2)
  expect(order).toContain("offline")
})

it("rejects a Host whose secret is unavailable before quiescing", async () => {
  const { dependencies, order } = harness()
  dependencies.book = {
    ...dependencies.book,
    loadCredential: async () => null,
  }

  await expect(
    switchCompanionHost({ accountId, hostId: "host-b", platform: "mobile" }, dependencies)
  ).rejects.toThrow(/credential is unavailable/i)
  expect(order).toEqual([])
})

it("re-pairs the same stable hostId by updating its record instead of adding a duplicate", async () => {
  const { dependencies } = harness()
  const upsert = jest.fn(async (draft: Parameters<CompanionCredentialBook["upsert"]>[0]) => ({
    ...host(draft.hostId),
    ...draft,
  }))
  const saveCredential = jest.fn().mockResolvedValue(undefined)
  dependencies.book = {
    ...dependencies.book,
    upsert,
    saveCredential,
  }

  await pairAndActivateCompanionHost(
    {
      accountId,
      platform: "mobile",
      config: {
        targetId: "host-a",
        accountId,
        baseUrl: "https://host-a-new.local:7890",
        deviceId: "device-host-a-new",
        devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
        deviceKeyThumbprint: "new-thumb",
        serverVersion: "2.0.0",
      },
    },
    dependencies
  )

  expect(upsert).toHaveBeenCalledTimes(1)
  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-a" }))
  expect(saveCredential).toHaveBeenCalledWith(
    { accountNamespace: accountId, hostId: "host-a" },
    expect.objectContaining({ devicePrivateKeyJwk: expect.objectContaining({ d: "new-secret" }) })
  )
})

it("removes a newly paired Host when its first activation fails", async () => {
  const { dependencies } = harness({ failReload: true })
  const hostB = host("host-b")
  let persisted = false
  const remove = jest.fn().mockResolvedValue(undefined)
  dependencies.book = {
    ...dependencies.book,
    get: async ({ hostId }: { hostId: string }) => {
      if (hostId === "host-b") return persisted ? hostB : null
      return host("host-a")
    },
    loadCredential: async ({ hostId }: { hostId: string }) => {
      if (hostId === "host-b" && !persisted) return null
      return { devicePrivateKeyJwk: { kty: "EC", d: `secret-${hostId}` } }
    },
    saveCredential: async () => {
      persisted = true
    },
    upsert: async () => {
      persisted = true
      return hostB
    },
    remove,
  }

  await expect(
    pairAndActivateCompanionHost(
      {
        accountId,
        platform: "mobile",
        config: {
          targetId: "host-b",
          accountId,
          baseUrl: hostB.endpoints.baseUrl,
          deviceId: hostB.deviceId,
          devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
          deviceKeyThumbprint: hostB.deviceKeyThumbprint,
          serverVersion: hostB.serverVersion,
        },
      },
      dependencies
    )
  ).rejects.toThrow("reload failed")

  expect(remove).toHaveBeenCalledWith({ accountNamespace: accountId, hostId: "host-b" })
  expect(await dependencies.book.getActive(accountId)).toEqual(host("host-a"))
})

it("deletes the runtime target a failed first pairing created, before its book record", async () => {
  const { dependencies, targets, order } = harness({ failReload: true })
  const hostC = host("host-c")
  let persisted = false
  dependencies.book = {
    ...dependencies.book,
    get: async ({ hostId }: { hostId: string }) =>
      hostId === "host-c" ? (persisted ? hostC : null) : host("host-a"),
    loadCredential: async ({ hostId }: { hostId: string }) =>
      hostId === "host-c" && !persisted
        ? null
        : { devicePrivateKeyJwk: { kty: "EC", d: `secret-${hostId}` } },
    saveCredential: async () => {
      persisted = true
    },
    upsert: async () => {
      persisted = true
      return hostC
    },
    remove: async () => {
      order.push("book:remove:host-c")
    },
  } as unknown as CompanionCredentialBook

  await expect(
    pairAndActivateCompanionHost(
      {
        accountId,
        platform: "web",
        config: {
          targetId: "host-c",
          accountId,
          baseUrl: hostC.endpoints.baseUrl,
          deviceId: hostC.deviceId,
          devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
          deviceKeyThumbprint: hostC.deviceKeyThumbprint,
          serverVersion: hostC.serverVersion,
        },
      },
      dependencies
    )
  ).rejects.toThrow("reload failed")

  // Left behind, this row is what the Host picker lists, and both switching to
  // it and removing it answer "Companion Host host-c is not paired."
  expect(targets.has("host-c")).toBe(false)
  expect(order.indexOf("registry:delete:host-c")).toBeLessThan(order.indexOf("book:remove:host-c"))
})

it("clears the active pointer with the target when the pairing rollback also failed", async () => {
  const { dependencies, targets, order } = harness({ failReload: true, failRollback: true })
  const hostC = host("host-c")
  let persisted = false
  dependencies.book = {
    ...dependencies.book,
    get: async ({ hostId }: { hostId: string }) =>
      hostId === "host-c" ? (persisted ? hostC : null) : host("host-a"),
    loadCredential: async ({ hostId }: { hostId: string }) =>
      hostId === "host-c" && !persisted
        ? null
        : { devicePrivateKeyJwk: { kty: "EC", d: `secret-${hostId}` } },
    saveCredential: async () => {
      persisted = true
    },
    upsert: async () => {
      persisted = true
      return hostC
    },
    remove: jest.fn().mockResolvedValue(undefined),
  } as unknown as CompanionCredentialBook

  await expect(
    pairAndActivateCompanionHost(
      {
        accountId,
        platform: "mobile",
        config: {
          targetId: "host-c",
          accountId,
          baseUrl: hostC.endpoints.baseUrl,
          deviceId: hostC.deviceId,
          devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
          deviceKeyThumbprint: hostC.deviceKeyThumbprint,
          serverVersion: hostC.serverVersion,
        },
      },
      dependencies
    )
  ).rejects.toThrow(/rollback was incomplete/i)

  expect(order).toContain("offline")
  // `deleteTarget` refuses the target the active pointer names, so without the
  // pointer-aware path the row would survive its own cleanup.
  expect(order).toContain("registry:delete-active:host-c")
  expect(targets.has("host-c")).toBe(false)
})

it("restores an active pairing before rolling back its bindings", async () => {
  const { dependencies, order } = harness()
  const initial = host("host-a")
  let active = initial
  dependencies.book = {
    ...dependencies.book,
    get: async () => active,
    getActive: async () => active,
    upsert: async (record) => (active = { ...active, ...record }),
    saveCredential: jest.fn(),
  }
  const reload = dependencies.reloadTransport
  dependencies.reloadTransport = async () => {
    if (active.deviceId !== initial.deviceId) throw new Error("new pairing unavailable")
    return reload()
  }
  dependencies.negotiateHost = async () => ({ compatible: true, operations: [], grants: [] })
  await expect(
    pairAndActivateCompanionHost(
      {
        accountId,
        platform: "mobile",
        config: {
          targetId: initial.hostId,
          accountId,
          baseUrl: initial.endpoints.baseUrl,
          deviceId: "replacement",
          devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
          deviceKeyThumbprint: "replacement-thumb",
          serverVersion: initial.serverVersion,
        },
      },
      dependencies
    )
  ).rejects.toThrow("new pairing unavailable")
  expect(active.deviceId).toBe(initial.deviceId)
  expect(order).not.toContain("offline")
  expect(order).not.toContain("sync:host-a")
  expect(order.filter((event) => event === "rebind:host-a")).toHaveLength(1)
})

it("restores the previous runtime target when a re-pair of the same Host fails", async () => {
  const { dependencies } = harness({ failReload: true })
  const upsertCompanionTarget = jest.fn(dependencies.registry.upsertCompanionTarget)
  dependencies.registry = { ...dependencies.registry, upsertCompanionTarget }
  dependencies.book = {
    ...dependencies.book,
    upsert: async (draft: Parameters<CompanionCredentialBook["upsert"]>[0]) => ({
      ...host(draft.hostId),
      ...draft,
    }),
    saveCredential: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
  } as unknown as CompanionCredentialBook

  await expect(
    pairAndActivateCompanionHost(
      {
        accountId,
        platform: "web",
        config: {
          targetId: "host-a",
          accountId,
          baseUrl: "https://host-a-new.local:7890",
          deviceId: "device-host-a-new",
          devicePrivateKeyJwk: { kty: "EC", d: "new-secret" },
          deviceKeyThumbprint: "new-thumb",
          serverVersion: "2.0.0",
        },
      },
      dependencies
    )
  ).rejects.toThrow("reload failed")

  // The book record is restored, so the target row must be too. Otherwise the
  // picker advertises an endpoint the restored credential cannot reach.
  expect(upsertCompanionTarget).toHaveBeenCalledTimes(2)
  expect(upsertCompanionTarget).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: "host-a",
      baseUrl: "https://host-a.local:7890",
      deviceId: "device-host-a",
      serverVersion: "1.0.0",
    })
  )
})

describe("renameCompanionHost", () => {
  function renameHarness(options: { withTarget?: boolean } = {}) {
    const records = new Map([["host-a", host("host-a")]])
    const upsert = jest.fn(async (draft: CompanionHostRecord) => {
      const saved = { ...draft, updatedAt: 2 }
      records.set(draft.hostId, saved)
      return saved
    })
    const book = {
      get: async ({ hostId }: { hostId: string }) => records.get(hostId) ?? null,
      upsert,
    } as unknown as CompanionCredentialBook
    const upsertCompanionTarget = jest.fn(async (input: { id: string }) => target(input.id))
    const registry = {
      listTargets: async () => (options.withTarget === false ? [] : [target("host-a")]),
      upsertCompanionTarget,
    } as unknown as HostOrchestrationDependencies["registry"]
    return { deps: { book, registry }, records, upsert, upsertCompanionTarget }
  }

  it("files the new name in the pairing record and the Host picker's target, and says so", async () => {
    const { deps, records, upsertCompanionTarget } = renameHarness()
    const heard = jest.fn()
    const stop = subscribeCompanionHostLabels(heard)
    const saved = await renameCompanionHost(
      { accountId, hostId: "host-a", label: "  Cloud \n box  " },
      deps
    )
    stop()
    expect(saved.label).toBe("Cloud box")
    expect(records.get("host-a")?.label).toBe("Cloud box")
    // Everything else about the pairing is untouched.
    expect(records.get("host-a")).toMatchObject({
      deviceId: "device-host-a",
      tlsPin: "pin-host-a",
      endpoints: { baseUrl: "https://host-a.local:7890" },
    })
    expect(upsertCompanionTarget).toHaveBeenCalledWith(
      expect.objectContaining({ id: "host-a", label: "Cloud box" })
    )
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it("does not create a runtime target the Host never had", async () => {
    const { deps, upsertCompanionTarget } = renameHarness({ withTarget: false })
    await renameCompanionHost({ accountId, hostId: "host-a", label: "Cloud box" }, deps)
    expect(upsertCompanionTarget).not.toHaveBeenCalled()
  })

  it("writes nothing for the same name, an empty one, or a Host that is not paired", async () => {
    const { deps, upsert } = renameHarness()
    const heard = jest.fn()
    window.addEventListener(COMPANION_HOST_LABEL_EVENT, heard)
    await renameCompanionHost({ accountId, hostId: "host-a", label: "Host host-a" }, deps)
    await expect(
      renameCompanionHost({ accountId, hostId: "host-a", label: " \t " }, deps)
    ).rejects.toThrow("cannot be empty")
    await expect(
      renameCompanionHost({ accountId, hostId: "host-z", label: "Cloud box" }, deps)
    ).rejects.toThrow("not paired")
    window.removeEventListener(COMPANION_HOST_LABEL_EVENT, heard)
    expect(upsert).not.toHaveBeenCalled()
    expect(heard).not.toHaveBeenCalled()
  })

  it("keeps at most 64 characters", async () => {
    const { deps } = renameHarness()
    const saved = await renameCompanionHost(
      { accountId, hostId: "host-a", label: "名".repeat(80) },
      deps
    )
    expect(Array.from(saved.label)).toHaveLength(64)
  })
})
