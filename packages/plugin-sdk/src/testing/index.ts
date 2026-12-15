/**
 * `@cognia/plugin-sdk/testing` — a fully mounted `PluginContext` and multi-plugin
 * test mesh (`createTestPluginMesh`) for plugin unit and contract tests.
 *
 * `createTestPluginContext()` mounts every namespace the contract catalog
 * lists, with recording stubs plus working in-memory `storage`, `secrets`,
 * `i18n`, `lifecycle`, and (when attached to a `createTestPluginMesh()`) real
 * cross-plugin `events.ipc` (including streaming RPC), `events.bus`, `libraries`,
 * `services`, `commands.executeCommand`, and plugin-defined `extensions`.
 */

import type {
  PluginContext,
  PluginDefinedExtensionPointSummary,
  PluginExtensionPointContribution,
  PluginExtensionPointDefinitionOptions,
  PluginOptionalServiceListener,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type {
  PluginLibraryClient,
  PluginLibraryModuleFactory,
  PluginLibraryOptionalCallResult,
} from "@cognia/plugin-contract/types/plugin/plugin-library"
import type {
  BusEvent,
  EventFilter,
  IpcExposedMethodDescriptor,
  IpcExposedMethodInfo,
  IpcExposedMethods,
  IpcExposedStreamDescriptor,
  IpcExposedStreamMethods,
  PluginIPCCallOptions,
} from "@cognia/plugin-contract/types/plugin/plugin-messaging"

import { PLUGIN_API_NAMESPACE_CONTRACTS } from "@cognia/plugin-contract/contracts/catalog"

export interface TestPluginContextCall {
  /** Catalog method id, e.g. `agent.registerTool`. */
  method: string
  args: unknown[]
}

export interface TestPluginContextOptions {
  pluginId?: string
  pluginPath?: string
  config?: Record<string, unknown>
  /** Which shell `ctx.capabilities` reports. Default `"desktop"`. */
  platform?: "desktop" | "mobile" | "web"
  /** Locale `ctx.i18n.getCurrentLocale()` reports. Default `"en"`. */
  locale?: string
  /**
   * Members that replace the stubs, merged per namespace:
   * `{ agent: { registerTool: jest.fn() } }` replaces only `registerTool`.
   */
  overrides?: { [K in keyof PluginContext]?: unknown }
}

export interface TestPluginContext {
  ctx: PluginContext
  /** Every stubbed call, in order (overrides are not recorded). */
  calls: TestPluginContextCall[]
  /** The argument lists of every call to one catalog method id. */
  callsTo(method: string): unknown[][]
  /** Run the disposers collected through `ctx.lifecycle.onDispose`, newest first. */
  dispose(): Promise<void>
}

export interface TestPluginMesh {
  /** Create a plugin context wired into this shared in-memory mesh. */
  addPlugin(options: TestPluginContextOptions & { pluginId: string }): TestPluginContext
  /** Register a direct JS library module factory for `providerId` / `moduleName`. */
  registerLibraryModule<T extends Record<string, unknown>>(
    providerId: string,
    moduleName: string,
    factory: PluginLibraryModuleFactory<T>,
    options?: { scope?: "per-consumer" | "shared" }
  ): void
  /** Publish a runtime service provider in the mesh. */
  registerService(serviceId: string, providerPluginId: string, version?: string): () => void
  /** Dispose every plugin added to the mesh. */
  disposeAll(): Promise<void>
}

const DISPOSER_PREFIXES = ["register", "on", "subscribe", "watch"]

function returnsDisposer(name: string): boolean {
  const leaf = name.slice(name.lastIndexOf(".") + 1)
  if (leaf === "use" || leaf === "exposeStream" || leaf === "contributeToExtensionPoint") {
    return true
  }
  return DISPOSER_PREFIXES.some(
    (prefix) =>
      leaf.startsWith(prefix) && leaf.length > prefix.length && /[A-Z]/.test(leaf[prefix.length]!)
  )
}

function interpolate(key: string, params?: Record<string, unknown>): string {
  if (!params) return key
  return key.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match
  )
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".")
  let holder = root
  for (const segment of segments.slice(0, -1)) {
    const next = holder[segment]
    if (next === undefined || next === null || typeof next !== "object") holder[segment] = {}
    holder = holder[segment] as Record<string, unknown>
  }
  holder[segments[segments.length - 1]!] = value
}

function createMemoryStore() {
  const values = new Map<string, unknown>()
  const secure = new Map<string, unknown>()
  return {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => {
      values.set(key, value)
    },
    delete: async (key: string) => {
      values.delete(key)
    },
    remove: async (key: string) => {
      values.delete(key)
    },
    has: async (key: string) => values.has(key),
    keys: async () => [...values.keys()],
    clear: async () => {
      values.clear()
      secure.clear()
    },
    getOrDefault: async (key: string, fallback: unknown) =>
      values.has(key) ? values.get(key) : fallback,
    getSecure: async (key: string) => secure.get(key),
    setSecure: async (key: string, value: unknown) => {
      secure.set(key, value)
    },
    isEncrypted: async (key: string) => secure.has(key),
    getUsage: async () => ({ keys: values.size + secure.size }),
  }
}

function createMemorySecrets() {
  const values = new Map<string, string>()
  return {
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value)
    },
    delete: async (key: string) => {
      values.delete(key)
    },
    has: async (key: string) => values.has(key),
    keys: async () => [...values.keys()],
    onDidChange: () => () => {},
  }
}

export function createTestPluginContext(options: TestPluginContextOptions = {}): TestPluginContext {
  const pluginId = options.pluginId ?? "test-plugin"
  const platform = options.platform ?? "desktop"
  const locale = options.locale ?? "en"
  const calls: TestPluginContextCall[] = []
  const disposers: Array<() => void | Promise<void>> = []
  const controller = new AbortController()

  const stub = (method: string) => {
    const disposer = returnsDisposer(method)
    return (...args: unknown[]) => {
      calls.push({ method, args })
      return disposer ? () => {} : undefined
    }
  }

  const ctx: Record<string, unknown> = {
    pluginId,
    pluginPath: options.pluginPath ?? `builtin://${pluginId}`,
    config: options.config ?? {},
  }

  for (const namespace of PLUGIN_API_NAMESPACE_CONTRACTS) {
    const surface: Record<string, unknown> = {}
    for (const method of namespace.methods) setPath(surface, method.name, stub(method.id))
    ctx[namespace.id] = surface
  }

  const logger = ctx.logger as Record<string, unknown>
  logger.child = (...args: unknown[]) => {
    calls.push({ method: "logger.child", args })
    return logger
  }
  logger.withContext = (...args: unknown[]) => {
    calls.push({ method: "logger.withContext", args })
    return logger
  }

  const i18n = ctx.i18n as Record<string, unknown>
  i18n.t = (key: string, params?: Record<string, unknown>) => {
    calls.push({ method: "i18n.t", args: [key, params] })
    return interpolate(key, params)
  }
  i18n.getCurrentLocale = () => locale
  i18n.getLocale = () => locale

  ctx.storage = createMemoryStore()
  ctx.secrets = createMemorySecrets()
  ctx.capabilities = {
    tauri: platform === "desktop",
    shellSpawn: false,
    mobile: platform === "mobile",
    web: platform === "web",
    browser: true,
    platform: platform === "desktop" ? "tauri" : platform,
    secretsBackend: platform === "desktop" ? "os-keyring" : "encrypted-web",
  }
  ctx.lifecycle = {
    signal: controller.signal,
    onDispose: (dispose: () => void | Promise<void>) => {
      calls.push({ method: "lifecycle.onDispose", args: [dispose] })
      disposers.push(dispose)
    },
  }

  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    const current = ctx[key]
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === "object"
    ) {
      ctx[key] = { ...(current as Record<string, unknown>), ...(value as Record<string, unknown>) }
    } else {
      ctx[key] = value
    }
  }

  return {
    ctx: ctx as unknown as PluginContext,
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method).map((call) => call.args),
    dispose: async () => {
      controller.abort()
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
  }
}

/**
 * Multi-plugin in-memory test harness (G05). Connects 2+ `TestPluginContext`
 * instances with working IPC RPC/streams, global EventBus, Library modules,
 * Service Registry, cross-plugin Commands, and plugin-defined Extension Points.
 */
export function createTestPluginMesh(): TestPluginMesh {
  const plugins = new Map<string, TestPluginContext>()
  const exposed = new Map<string, Map<string, IpcExposedMethodDescriptor>>()
  const exposedStreams = new Map<string, Map<string, IpcExposedStreamDescriptor>>()
  const ipcChannels = new Map<
    string,
    Set<{ pluginId: string; handler: (data: unknown, senderId: string) => void }>
  >()
  const busSubs = new Map<
    string,
    {
      pluginId: string
      eventType: string | RegExp
      handler: (event: BusEvent<unknown>) => void
      once: boolean
      filter?: EventFilter
    }
  >()
  const busHistory: BusEvent[] = []
  let seq = 0

  const libraryModules = new Map<
    string,
    {
      factory: PluginLibraryModuleFactory
      scope: "per-consumer" | "shared"
      instances: WeakMap<TestPluginContext, Promise<Record<string, unknown>>>
    }
  >()
  const services = new Map<string, { pluginId: string; version: string; generation: number }>()
  const serviceListeners = new Map<string, Set<() => void>>()
  const slashCommands = new Map<
    string,
    {
      id: string
      name: string
      pluginId: string
      description?: string
      handler: (args: string, context?: unknown) => unknown
    }
  >()
  const extPoints = new Map<string, PluginDefinedExtensionPointSummary>()
  const extContribs = new Map<string, PluginExtensionPointContribution[]>()
  const extListeners = new Map<
    string,
    Set<(contributions: PluginExtensionPointContribution[]) => void>
  >()

  const notifyService = (serviceId: string) => {
    for (const refresh of [...(serviceListeners.get(serviceId) ?? [])]) refresh()
  }

  function observeService(
    owner: TestPluginContext,
    serviceId: string,
    listener: PluginOptionalServiceListener
  ) {
    const listeners = serviceListeners.get(serviceId) ?? new Set()
    serviceListeners.set(serviceId, listeners)
    let current: AbortController | undefined
    let cleanup: Promise<void> = Promise.resolve()
    let closed = false
    const retire = () => {
      if (!current) return
      current.abort()
      current = undefined
    }
    const refresh = () => {
      retire()
      const controller = new AbortController()
      current = controller
      const provider = services.get(serviceId)
      const disposers: Array<() => void | Promise<void>> = []
      const ready = Promise.resolve(
        listener({
          serviceId,
          provider: provider && { ...provider },
          lifecycle: {
            token: {
              realmId: "global",
              pluginId: owner.ctx.pluginId,
              generation: 1,
              scopeId: `mesh:${serviceId}:${++seq}`,
            },
            signal: controller.signal,
            onDispose: (dispose) => {
              disposers.push(dispose)
            },
          },
        })
      )
      controller.signal.addEventListener(
        "abort",
        () => {
          cleanup = cleanup.then(async () => {
            const dispose = await ready
            if (dispose) await dispose()
            for (const fn of disposers.reverse()) await fn()
          })
        },
        { once: true }
      )
    }
    listeners.add(refresh)
    const off = () => {
      if (!closed) {
        closed = true
        listeners.delete(refresh)
        if (!listeners.size) serviceListeners.delete(serviceId)
        retire()
      }
      return cleanup
    }
    owner.ctx.lifecycle.onDispose(off)
    refresh()
    return off
  }

  const notifyExtPoint = (pointId: string) => {
    const listeners = extListeners.get(pointId)
    if (!listeners) return
    const snapshot = [...(extContribs.get(pointId) ?? [])]
    for (const listener of [...listeners]) listener(snapshot)
  }

  return {
    addPlugin(options) {
      const pluginId = options.pluginId
      const holder: { instance?: TestPluginContext } = {}
      const callSignal = (options?: PluginIPCCallOptions) => {
        const lifetime = holder.instance!.ctx.lifecycle.signal
        const signal = options?.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime
        signal.throwIfAborted()
        return signal
      }

      const callRpc = async <T = unknown>(
        targetId: string,
        method: string,
        args: unknown[] = [],
        options?: PluginIPCCallOptions
      ): Promise<T> => {
        const signal = callSignal(options)
        const entry = exposed.get(targetId)?.get(method)
        if (!entry) throw new Error(`Method ${method} not found in plugin ${targetId}`)
        return (await (entry.withContext
          ? entry.handler(args, {
              callerId: pluginId,
              signal,
            })
          : entry.handler(...args))) as T
      }

      const callStreamRpc = async function* <T = unknown>(
        targetId: string,
        method: string,
        args: unknown[] = [],
        callOptions?: PluginIPCCallOptions
      ): AsyncIterable<T> {
        const signal = callSignal(callOptions)
        const entry = exposedStreams.get(targetId)?.get(method)
        if (!entry) throw new Error(`Stream method ${method} not found in plugin ${targetId}`)
        const iterable = await entry.handler(args, {
          callerId: pluginId,
          signal,
        })
        for await (const chunk of iterable) {
          signal.throwIfAborted()
          yield chunk as T
        }
      }

      const importLibModule = async <T extends Record<string, unknown>>(
        providerId: string,
        moduleName: string
      ): Promise<T> => {
        const key = `${providerId}::${moduleName}`
        const reg = libraryModules.get(key)
        if (!reg) throw new Error(`Library module ${providerId}/${moduleName} is not registered`)
        const shared = reg.scope === "shared"
        const cache = reg.instances
        const owner = shared ? plugins.get(providerId) : holder.instance
        if (!owner || owner.ctx.lifecycle.signal.aborted)
          throw new Error("Library scope is unavailable")
        let pending = cache.get(owner)
        if (!pending) {
          pending = Promise.resolve()
            .then(() => reg.factory(owner.ctx))
            .then(async (mod) => {
              if (owner.ctx.lifecycle.signal.aborted || libraryModules.get(key) !== reg) {
                await mod.dispose?.()
                throw new Error("Library scope was disposed")
              }
              if (mod.dispose) owner.ctx.lifecycle.onDispose(mod.dispose)
              return mod.exports
            })
          cache.set(owner, pending)
          void pending.catch(() => {
            if (cache.get(owner) === pending) cache.delete(owner)
          })
        }
        return (await pending) as T
      }

      const resolveSvc = (serviceId: string) => {
        const rec = services.get(serviceId)
        if (!rec) throw new Error(`Service "${serviceId}" has no active provider`)
        return rec
      }

      const describeExposedMethods = (targetId: string): IpcExposedMethodInfo[] => {
        const visible = ({ allowedCallers }: { allowedCallers?: string[] }) =>
          pluginId === targetId || !allowedCallers || allowedCallers.includes(pluginId)
        const methods: IpcExposedMethodInfo[] = []
        for (const [name, entry] of exposed.get(targetId) ?? []) {
          if (visible(entry))
            methods.push({ name, description: entry.description, schema: entry.schema })
        }
        for (const [name, entry] of exposedStreams.get(targetId) ?? []) {
          if (visible(entry))
            methods.push({
              name,
              description: entry.description,
              schema: entry.schema,
              streaming: true,
            })
        }
        return methods
      }

      const meshOverrides: NonNullable<TestPluginContextOptions["overrides"]> = {
        events: {
          ipc: {
            send: async (targetId: string, channel: string, data: unknown) => {
              for (const sub of ipcChannels.get(channel) ?? []) {
                if (sub.pluginId === targetId) sub.handler(data, pluginId)
              }
            },
            broadcast: (channel: string, data: unknown, opts?: { to?: string[] }) => {
              const allow = opts?.to ? new Set(opts.to) : null
              for (const sub of ipcChannels.get(channel) ?? []) {
                if (sub.pluginId !== pluginId && (!allow || allow.has(sub.pluginId))) {
                  sub.handler(data, pluginId)
                }
              }
            },
            on: (channel: string, handler: (data: unknown, senderId: string) => void) => {
              const set = ipcChannels.get(channel) ?? new Set()
              const entry = { pluginId, handler }
              set.add(entry)
              ipcChannels.set(channel, set)
              return () => set.delete(entry)
            },
            expose: (methods: IpcExposedMethods) => {
              const map = exposed.get(pluginId) ?? new Map()
              for (const [name, fn] of Object.entries(methods)) {
                map.set(name, typeof fn === "function" ? { handler: fn } : fn)
              }
              exposed.set(pluginId, map)
            },
            call: callRpc,
            getExposedMethods: (targetId: string) => [
              ...new Set(describeExposedMethods(targetId).map((entry) => entry.name)),
            ],
            describeExposedMethods,
            exposeStream: (methods: IpcExposedStreamMethods) => {
              const map = exposedStreams.get(pluginId) ?? new Map()
              const registered = new Map<string, IpcExposedStreamDescriptor>()
              for (const [name, fn] of Object.entries(methods)) {
                map.set(name, typeof fn === "function" ? { handler: fn } : fn)
                registered.set(name, map.get(name)!)
              }
              exposedStreams.set(pluginId, map)
              return () => {
                for (const [name, entry] of registered)
                  if (map.get(name) === entry) map.delete(name)
              }
            },
            callStream: callStreamRpc,
          },
          bus: {
            emit: <T>(eventType: string, payload: T, metadata?: Record<string, unknown>) => {
              const event: BusEvent<T> = {
                id: `evt-${++seq}`,
                type: eventType,
                source: { type: "plugin", id: pluginId },
                payload,
                timestamp: Date.now(),
                ...(metadata ? { metadata } : {}),
              }
              busHistory.push(event)
              for (const [id, sub] of [...busSubs.entries()]) {
                const match =
                  typeof sub.eventType === "string"
                    ? sub.eventType === "*" || sub.eventType === eventType
                    : sub.eventType.test(eventType)
                if (!match) continue
                if (sub.filter?.sourceId && sub.filter.sourceId !== pluginId) continue
                sub.handler(event)
                if (sub.once) busSubs.delete(id)
              }
              return event.id
            },
            on: <T>(
              eventType: string | RegExp,
              handler: (event: BusEvent<T>) => void,
              filter?: EventFilter
            ) => {
              const id = `sub-${++seq}`
              busSubs.set(id, {
                pluginId,
                eventType,
                handler: handler as (event: BusEvent<unknown>) => void,
                once: false,
                filter,
              })
              return () => busSubs.delete(id)
            },
            once: <T>(
              eventType: string | RegExp,
              handler: (event: BusEvent<T>) => void,
              filter?: EventFilter
            ) => {
              const id = `sub-${++seq}`
              busSubs.set(id, {
                pluginId,
                eventType,
                handler: handler as (event: BusEvent<unknown>) => void,
                once: true,
                filter,
              })
              return () => busSubs.delete(id)
            },
            off: (id: string) => {
              if (busSubs.get(id)?.pluginId === pluginId) busSubs.delete(id)
            },
            offAll: () => {
              for (const [id, sub] of [...busSubs.entries()]) {
                if (sub.pluginId === pluginId) busSubs.delete(id)
              }
            },
            getHistory: (eventType?: string | RegExp, limit?: number) => {
              let list = [...busHistory]
              if (eventType) {
                list = list.filter((e) =>
                  typeof eventType === "string" ? e.type === eventType : eventType.test(e.type)
                )
              }
              return limit ? list.slice(-limit) : list
            },
          },
        },
        libraries: {
          importModule: importLibModule,
          tryImportModule: async <T extends Record<string, unknown>>(
            providerId: string,
            moduleName: string
          ) => {
            if (!libraryModules.has(`${providerId}::${moduleName}`)) return undefined
            return importLibModule<T>(providerId, moduleName)
          },
          call: callRpc,
          tryCall: async <T = unknown>(
            providerId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: PluginIPCCallOptions
          ): Promise<PluginLibraryOptionalCallResult<T>> => {
            if (!exposed.get(providerId)?.has(method)) return { available: false }
            return {
              available: true,
              value: await callRpc<T>(providerId, method, args, callOptions),
            }
          },
          callStream: callStreamRpc,
          createClient: <
            TMethods extends Record<string, (...args: never[]) => unknown> = Record<
              string,
              (...args: unknown[]) => unknown
            >,
          >(
            providerId: string,
            callOptions?: PluginIPCCallOptions
          ) =>
            new Proxy({} as PluginLibraryClient<TMethods>, {
              get: (_target, prop) => {
                if (typeof prop !== "string" || prop === "then") return undefined
                return (...args: unknown[]) => callRpc(providerId, prop, args, callOptions)
              },
            }),
        },
        services: {
          isAvailable: (serviceId: string) => services.has(serviceId),
          describeExposedMethods: (serviceId: string) => {
            const provider = services.get(serviceId)
            return provider ? describeExposedMethods(provider.pluginId) : []
          },
          getProvider: (serviceId: string) => {
            const rec = services.get(serviceId)
            return rec ? { ...rec } : undefined
          },
          onOptionalServiceChange: (serviceId: string, listener: PluginOptionalServiceListener) =>
            observeService(holder.instance!, serviceId, listener),
          call: <T = unknown>(
            serviceId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: PluginIPCCallOptions
          ) => callRpc<T>(resolveSvc(serviceId).pluginId, method, args, callOptions),
          tryCall: async <T = unknown>(
            serviceId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: PluginIPCCallOptions
          ): Promise<PluginLibraryOptionalCallResult<T>> => {
            const rec = services.get(serviceId)
            if (!rec || !exposed.get(rec.pluginId)?.has(method)) return { available: false }
            return {
              available: true,
              value: await callRpc<T>(rec.pluginId, method, args, callOptions),
            }
          },
          callStream: <T = unknown>(
            serviceId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: PluginIPCCallOptions
          ) => callStreamRpc<T>(resolveSvc(serviceId).pluginId, method, args, callOptions),
          importModule: <T extends Record<string, unknown>>(
            serviceId: string,
            moduleName: string
          ) => importLibModule<T>(resolveSvc(serviceId).pluginId, moduleName),
          tryImportModule: async <T extends Record<string, unknown>>(
            serviceId: string,
            moduleName: string
          ) => {
            const rec = services.get(serviceId)
            if (!rec || !libraryModules.has(`${rec.pluginId}::${moduleName}`)) return undefined
            return importLibModule<T>(rec.pluginId, moduleName)
          },
          createClient: <
            TMethods extends Record<string, (...args: never[]) => unknown> = Record<
              string,
              (...args: unknown[]) => unknown
            >,
          >(
            serviceId: string,
            callOptions?: PluginIPCCallOptions
          ) =>
            new Proxy({} as PluginLibraryClient<TMethods>, {
              get: (_target, prop) => {
                if (typeof prop !== "string" || prop === "then") return undefined
                return (...args: unknown[]) =>
                  callRpc(resolveSvc(serviceId).pluginId, prop, args, callOptions)
              },
            }),
        },
        commands: {
          registerSlashCommand: (input: {
            id: string
            name?: string
            description?: string
            handler: (args: string, context?: unknown) => unknown
          }) => {
            const fullId = `${pluginId}.${input.id}`
            slashCommands.set(fullId, {
              id: fullId,
              name: input.name ?? input.id,
              pluginId,
              description: input.description,
              handler: input.handler,
            })
            return () => slashCommands.delete(fullId)
          },
          unregisterSlashCommand: (id: string) => {
            const fullId = id.startsWith(`${pluginId}.`) ? id : `${pluginId}.${id}`
            return slashCommands.delete(fullId)
          },
          listSlashCommands: () =>
            [...slashCommands.values()].map(({ handler: _h, ...summary }) => summary),
          executeCommand: async (commandId: string, args = "", context?: unknown) => {
            const entry = slashCommands.get(commandId.replace(/^\/+/, ""))
            if (!entry) return null
            return (await entry.handler(args, context)) ?? {}
          },
        },
        extensions: {
          defineExtensionPoint: <T = unknown>(
            name: string,
            defOptions?: PluginExtensionPointDefinitionOptions
          ) => {
            const pointId = `${pluginId}.${name}`
            const definition = {
              id: pointId,
              ownerPluginId: pluginId,
              description: defOptions?.description,
              version: defOptions?.version,
              contributionCount: extContribs.get(pointId)?.length ?? 0,
            }
            extPoints.set(pointId, definition)
            return {
              id: pointId,
              getContributions: () =>
                [...(extContribs.get(pointId) ?? [])] as PluginExtensionPointContribution<T>[],
              onDidChange: (
                listener: (contributions: PluginExtensionPointContribution<T>[]) => void
              ) => {
                const set = extListeners.get(pointId) ?? new Set()
                set.add(listener as (c: PluginExtensionPointContribution[]) => void)
                extListeners.set(pointId, set)
                return () => set.delete(listener as (c: PluginExtensionPointContribution[]) => void)
              },
              dispose: () => {
                if (extPoints.get(pointId) === definition) extPoints.delete(pointId)
              },
            }
          },
          contributeToExtensionPoint: <T = unknown>(
            pointId: string,
            value: T,
            contributionOptions?: { id?: string; priority?: number }
          ) => {
            const id = contributionOptions?.id ?? `${pluginId}:${++seq}`
            const list = extContribs.get(pointId) ?? []
            const contribution = {
              id,
              pointId,
              contributorPluginId: pluginId,
              priority: contributionOptions?.priority ?? 0,
              value,
            }
            const index = list.findIndex((c) => c.id === id && c.contributorPluginId === pluginId)
            if (index < 0) list.push(contribution)
            else list[index] = contribution
            list.sort((a, b) => b.priority - a.priority)
            extContribs.set(pointId, list)
            notifyExtPoint(pointId)
            return () => {
              extContribs.set(
                pointId,
                (extContribs.get(pointId) ?? []).filter((c) => c !== contribution)
              )
              notifyExtPoint(pointId)
            }
          },
          getExtensionPointContributions: <T = unknown>(pointId: string) =>
            [...(extContribs.get(pointId) ?? [])] as PluginExtensionPointContribution<T>[],
          onExtensionPointChange: <T = unknown>(
            pointId: string,
            listener: (contributions: PluginExtensionPointContribution<T>[]) => void
          ) => {
            const set = extListeners.get(pointId) ?? new Set()
            set.add(listener as (c: PluginExtensionPointContribution[]) => void)
            extListeners.set(pointId, set)
            return () => set.delete(listener as (c: PluginExtensionPointContribution[]) => void)
          },
          listExtensionPoints: () =>
            [...extPoints.values()].map((p) => ({
              ...p,
              contributionCount: extContribs.get(p.id)?.length ?? 0,
            })),
        },
      }

      const mergedOverrides: NonNullable<TestPluginContextOptions["overrides"]> = {
        ...meshOverrides,
        ...(options.overrides ?? {}),
      }
      holder.instance = createTestPluginContext({ ...options, overrides: mergedOverrides })
      holder.instance.ctx.lifecycle.onDispose(() => {
        exposed.delete(pluginId)
        exposedStreams.delete(pluginId)
        for (const [id, service] of services) {
          if (service.pluginId === pluginId) {
            services.delete(id)
            notifyService(id)
          }
        }
        for (const key of libraryModules.keys()) {
          if (key.startsWith(`${pluginId}::`)) {
            libraryModules.delete(key)
          }
        }
        plugins.delete(pluginId)
      })
      plugins.set(pluginId, holder.instance)
      return holder.instance
    },

    registerLibraryModule(providerId, moduleName, factory, opts) {
      libraryModules.set(`${providerId}::${moduleName}`, {
        factory: factory as PluginLibraryModuleFactory,
        scope: opts?.scope ?? "per-consumer",
        instances: new WeakMap(),
      })
    },

    registerService(serviceId, providerPluginId, version = "1.0.0") {
      const generation = ++seq
      services.set(serviceId, { pluginId: providerPluginId, version, generation })
      notifyService(serviceId)
      return () => {
        if (services.get(serviceId)?.generation === generation) {
          services.delete(serviceId)
          notifyService(serviceId)
        }
      }
    },

    async disposeAll() {
      for (const p of [...plugins.values()].reverse()) await p.dispose()
      plugins.clear()
      exposed.clear()
      exposedStreams.clear()
      libraryModules.clear()
      services.clear()
      serviceListeners.clear()
      ipcChannels.clear()
      busSubs.clear()
      busHistory.length = 0
      slashCommands.clear()
      extPoints.clear()
      extListeners.clear()
      extContribs.clear()
    },
  }
}
