import {
  copyPersonalOperation,
  retainPersonalFailure,
  bindPersonalOperationSources,
  mostSpecificPersonalOperation,
  personalOperationSources,
  cachedPersonalDispatchFence,
} from "@/lib/execution/personal-operation"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import {
  createElement,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  Suspense,
  type ComponentType,
} from "react"
import { assertPluginComponent } from "@cognia/plugin-contract/lib/plugin/core/plugin-component"

/** A Host operation without personal provenance is never an outside-dispatch read. */
export const HOST_BACKGROUND: Readonly<PersonalCredentialContext> = Object.freeze({
  executionRunId: "",
})

// Plugin APIs are registered once, outside any invocation. Browser runtimes have
// no async-local storage, so retain every Host-bound invocation until its actual
// callback settles. Only a verified Host parent -> job chain may overlap;
// unrelated runs fail closed. Public plugin fields cannot establish a chain.
interface PluginExposure {
  id: number
  sources: Set<PersonalCredentialContext>
}
let exposureSequence = 0
const pluginExposures = new Map<string, PluginExposure>()
/** A newly published context starts a new runtime instance. Old API closures retain their old exposure. */
export function beginPluginEgressInstance(pluginId: string): void {
  pluginExposures.set(pluginId, { id: ++exposureSequence, sources: new Set() })
}
function pluginExposure(pluginId: string): PluginExposure {
  let instance = pluginExposures.get(pluginId)
  if (!instance) {
    instance = { id: ++exposureSequence, sources: new Set() }
    pluginExposures.set(pluginId, instance)
  }
  return instance
}
/** Credential authority stays invocation-local; egress retains every producer exposed to this instance. */
export function pluginEgressInstanceKey(pluginId: string): number {
  return pluginExposure(pluginId).id
}
export function pluginEgressContextResolver(pluginId: string): () => PersonalCredentialContext {
  const instance = pluginExposure(pluginId)
  return () => {
    const active = pluginExecutionContext(pluginId)
    const sources = [...instance.sources.values(), ...(active ? [active] : [])]
    if (
      sources.length &&
      sources.every(
        (source) =>
          !personalOperationSources(source) && contextKey(source) === contextKey(sources[0]!)
      )
    )
      return active ?? sources[0]!
    return sources.length ? bindPersonalOperationSources({}, sources) : {}
  }
}
export function pluginEgressContext(pluginId: string): PersonalCredentialContext {
  return pluginEgressContextResolver(pluginId)()
}

const invocations = new Map<string, Set<PersonalCredentialContext>>()
// Only the synchronous entry into a Host dispatch may lend its identity to a
// registered callback. An unrelated background callback must not borrow a
// local-person invocation merely because that invocation is still awaiting.
const dispatching = new Map<string, PersonalCredentialContext>()
export function pluginDispatchContext(pluginId: string): PersonalCredentialContext {
  const context = dispatching.get(pluginId) ?? HOST_BACKGROUND
  return copyPersonalOperation(context, { ...context })
}
const callbackReceivers = new WeakMap<object, object>()
const delegatedAncestors = new WeakMap<PersonalCredentialContext, ReadonlySet<string>>()
const localProofIds = new WeakMap<symbol, number>()
const registeredProofIds = new Map<symbol, number>()
let nextLocalProofId = 0
function localProofKey(proof: PersonalCredentialContext["localAuthorization"]) {
  if (proof === undefined) return null
  // Untyped callers can pass anything; credential admission refuses it.
  if (typeof proof !== "symbol") return "forged"
  if (Symbol.keyFor(proof) === undefined) {
    let id = localProofIds.get(proof)
    if (id === undefined) {
      id = ++nextLocalProofId
      localProofIds.set(proof, id)
    }
    return id
  }
  let id = registeredProofIds.get(proof)
  if (id === undefined) {
    id = ++nextLocalProofId
    registeredProofIds.set(proof, id)
  }
  return id
}
const contextKey = (context: PersonalCredentialContext) =>
  JSON.stringify([
    context.sessionId,
    context.executionRunId,
    localProofKey(context.localAuthorization),
    context.personalEgressBlocked === true,
  ])

/** Later Host state may narrow a captured read, never replace its authority. */
export function restrictPluginCredentialContext(
  captured: PersonalCredentialContext | undefined,
  current: PersonalCredentialContext | undefined
): PersonalCredentialContext | undefined {
  if (current && (!captured || contextKey(current) !== contextKey(captured)))
    return { executionRunId: "" }
  return (
    captured &&
    copyPersonalOperation(captured, {
      ...captured,
      ...(current?.externalEngine ? { externalEngine: true } : {}),
    })
  )
}

export function pluginExecutionContext(pluginId: string): PersonalCredentialContext | undefined {
  const active = invocations.get(pluginId)
  if (!active?.size) return undefined
  const contexts = [...active]
  const leaf = contexts.find((candidate) =>
    contexts.every(
      (item) =>
        contextKey(item) === contextKey(candidate) ||
        delegatedAncestors.get(candidate)?.has(contextKey(item))
    )
  )
  if (!leaf)
    return bindPersonalOperationSources(
      {
        executionRunId: "",
        ...(contexts.some((item) => item.personalEgressBlocked)
          ? { personalEgressBlocked: true as const }
          : {}),
      },
      contexts
    )
  const result = {
    ...leaf,
    ...(contexts.some((item) => item.personalEgressBlocked)
      ? { personalEgressBlocked: true as const }
      : {}),
    ...(contexts.some((item) => item.externalEngine) ? { externalEngine: true } : {}),
  }
  const specific = mostSpecificPersonalOperation(contexts)
  return specific
    ? copyPersonalOperation(specific, result)
    : bindPersonalOperationSources(
        {
          executionRunId: "",
          ...(result.personalEgressBlocked ? { personalEgressBlocked: true as const } : {}),
        },
        contexts
      )
}

/** The runs that the plugin's open calls belong to, for when nothing says which call this is. */
export function openPluginRunIds(pluginId: string): string[] {
  const runs = [...(invocations.get(pluginId) ?? [])].map(({ executionRunId }) => executionRunId)
  return [...new Set(runs.filter((id): id is string => !!id))]
}

/** Host dispatch only; never called with plugin/model arguments. */
export function withPluginExecutionContext<T>(
  pluginId: string,
  context: PersonalCredentialContext,
  task: () => T,
  attemptSignal?: AbortSignal
): T {
  return bindPluginExecutionContext(pluginId, context, task, undefined, attemptSignal)
}

/** Load canonical policy only at dispatch, after the Host DB runtime is ready. */
async function explicitContentExposure(context: PersonalCredentialContext): Promise<boolean> {
  const { personalContentExposed } = await import("@/lib/execution/personal-egress")
  return personalContentExposed(context)
}

// A child can carry the exact Host-created signal even across awaits. Only
// use this association for lineage, never to select credential authority.
const toolAttempts = new WeakMap<PersonalCredentialContext, AbortSignal>()

export function pluginChildRunOrigin(pluginId: string, signal?: AbortSignal) {
  if (signal) {
    const matches = [...(invocations.get(pluginId) ?? [])].filter(
      (binding) => toolAttempts.get(binding) === signal
    )
    if (matches.length === 1) {
      const match = matches[0]!
      const {
        sessionId,
        executionRunId,
        executionRunParentId,
        executionRunReserved,
        personalEgressBlocked,
      } = match
      return copyPersonalOperation(match, {
        sessionId,
        executionRunId,
        ...(executionRunParentId !== undefined ? { executionRunParentId } : {}),
        ...(executionRunReserved !== undefined ? { executionRunReserved } : {}),
        ...(personalEgressBlocked ? { personalEgressBlocked } : {}),
      })
    }
  }
  return pluginExecutionContext(pluginId)
}

/** Snapshot before content handoff. Later marks cannot retroactively taint a delivery. */
export function withPluginContentDispatch<T>(
  pluginId: string,
  context: PersonalCredentialContext,
  task: () => T | Promise<T>,
  attemptSignal?: AbortSignal
): Promise<T> {
  const instance = pluginExposure(pluginId)
  const dispatch = (fenced: boolean): Promise<T> => {
    if (fenced) instance.sources.add({ personalEgressBlocked: true })
    try {
      return Promise.resolve(
        bindPluginExecutionContext(pluginId, context, task, undefined, attemptSignal)
      ) as Promise<T>
    } catch (error) {
      return Promise.reject(error)
    }
  }
  const cached = cachedPersonalDispatchFence(context)
  return cached === undefined ? explicitContentExposure(context).then(dispatch) : dispatch(cached)
}

function bindPluginExecutionContext<T>(
  pluginId: string,
  context: PersonalCredentialContext,
  task: () => T,
  ancestors?: ReadonlySet<string>,
  attemptSignal?: AbortSignal
): T {
  const binding = copyPersonalOperation(context, {
    ...context,
    ...(context.executionRunId === undefined && context.localAuthorization === undefined
      ? HOST_BACKGROUND
      : {}),
  })
  const active = invocations.get(pluginId) ?? new Set<PersonalCredentialContext>()
  const same = [...active].find((item) => contextKey(item) === contextKey(binding))
  const inherited = ancestors ?? (same && delegatedAncestors.get(same))
  if (inherited) delegatedAncestors.set(binding, inherited)
  if (attemptSignal) toolAttempts.set(binding, attemptSignal)
  active.add(binding)
  invocations.set(pluginId, active)
  const release = () => {
    active.delete(binding)
    if (!active.size) invocations.delete(pluginId)
  }
  try {
    const previous = dispatching.get(pluginId)
    dispatching.set(pluginId, binding)
    let result: T
    try {
      result = task()
    } finally {
      if (previous) dispatching.set(pluginId, previous)
      else dispatching.delete(pluginId)
    }
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function")
      return Promise.resolve(result).then(
        (value) => finish(value, release),
        (error) => {
          release()
          throw retainPersonalFailure(error, binding)
        }
      ) as T
    return finish(result, release)
  } catch (error) {
    release()
    throw retainPersonalFailure(error, binding)
  }
}

function isIterator(value: unknown): value is Iterator<unknown> & object {
  return (
    !!value &&
    typeof value === "object" &&
    "next" in value &&
    typeof value.next === "function" &&
    (Symbol.asyncIterator in value || Symbol.iterator in value)
  )
}

/** A yielded stream is still executing between next() calls. Keep its binding
 * until done/return/throw actually settles, including cancellation cleanup. */
function finish<T>(value: T, release: () => void): T {
  if (!isIterator(value)) {
    release()
    return value
  }
  const iterator = new Proxy(value, {
    get(target, key) {
      if (key === Symbol.asyncIterator || key === Symbol.iterator) {
        if (!(key in target)) return undefined
        return () => iterator
      }
      const method = Reflect.get(target, key, target)
      if (!["next", "return", "throw"].includes(String(key)) || typeof method !== "function")
        return method
      return (...args: unknown[]) => {
        const settle = (step: IteratorResult<unknown>) => {
          if (step.done) release()
          return step
        }
        try {
          const step = Reflect.apply(method, target, args)
          return step && typeof step.then === "function"
            ? Promise.resolve(step).then(settle, (error) => {
                release()
                throw error
              })
            : settle(step)
        } catch (error) {
          release()
          throw error
        }
      }
    },
  })
  return iterator as T
}

const synchronousCallbacks = new WeakMap<
  object,
  { neutral: unknown; methods?: readonly string[] }
>()
const callbackExecutions = new WeakMap<object, () => PersonalCredentialContext>()
/** Host registrars provide the declared synchronous refusal value. */
export function markPluginSynchronousCallback<T extends object>(
  callback: T,
  neutral: unknown,
  methods?: readonly string[]
): T {
  let target: object | undefined = callback
  const visited = new Set<object>()
  while (target && !visited.has(target)) {
    visited.add(target)
    synchronousCallbacks.set(target, { neutral, methods })
    target = callbackReceivers.get(target)
  }
  return callback
}

/** The fields React keeps on a `memo`, `forwardRef` or `lazy` component. */
interface WrappedComponent {
  $$typeof: symbol
  type: object
  compare: ((previous: object, next: object) => boolean) | null
  render: (...args: never[]) => unknown
  _init: (payload: unknown) => object
  _payload: unknown
}

/** What the plugin wrote, without the facades `bindPluginCallbacks` put in front of it. */
function pluginOriginal(value: object): object {
  let original = value
  while (callbackReceivers.has(original)) original = callbackReceivers.get(original)!
  return original
}

/** Wait for a `lazy` component the way React does: its initializer throws what it waits for. */
async function resolveLazyComponent(component: WrappedComponent): Promise<object> {
  for (;;) {
    try {
      return component._init(component._payload)
    } catch (pending) {
      if (typeof (pending as PromiseLike<unknown> | undefined)?.then !== "function") throw pending
      await pending
    }
  }
}

/**
 * Rebuild a component so that its function bodies run inside the plugin's
 * identity. A class stays the plugin's own, because React has to construct it.
 */
function bindComponentBody(
  pluginId: string,
  component: object,
  execution: (() => PersonalCredentialContext) | undefined
): ComponentType<object> {
  const original = pluginOriginal(component)
  const bind = <F extends object>(body: F, neutral: unknown): F =>
    bindPluginCallbacks(pluginId, markPluginSynchronousCallback(body, neutral), execution)
  if (typeof original === "function")
    return (original.prototype?.isReactComponent
      ? original
      : bind(original, null)) as unknown as ComponentType<object>
  const wrapped = original as WrappedComponent
  switch (wrapped.$$typeof) {
    case Symbol.for("react.memo"):
      return memo(
        bindComponentBody(pluginId, wrapped.type, execution),
        wrapped.compare ? bind(wrapped.compare, false) : undefined
      )
    case Symbol.for("react.forward_ref"):
      return forwardRef(bind(wrapped.render, null) as never)
    default: {
      const Loaded = lazy(async () => ({
        default: bindComponentBody(pluginId, await resolveLazyComponent(wrapped), execution),
      }))
      // Its own boundary: a surface mounts what a plugin registered without
      // knowing that it loads, and must not disappear while it does.
      return function PluginLazy(props) {
        return createElement(Suspense, { fallback: null }, createElement(Loaded, props))
      }
    }
  }
}

/**
 * Turn a component a plugin handed over into one the Host may mount: React
 * reaches the plugin's code, its constructor and its `lazy` import included,
 * only after the Host render gate passes. `source` names the component in the
 * error for a value that is not one.
 */
export function markPluginSynchronousRenderer<T extends object>(
  pluginId: string,
  component: T,
  source = "the component"
): T {
  assertPluginComponent(component, source)
  const original = pluginOriginal(component)
  const execution =
    callbackExecutions.get(component) ??
    callbackExecutions.get((original as Partial<WrappedComponent>).render ?? component)
  if (typeof original === "function" && !original.prototype?.isReactComponent)
    return callbackReceivers.has(component)
      ? markPluginSynchronousCallback(component, null)
      : bindPluginCallbacks(pluginId, markPluginSynchronousCallback(component, null), execution)
  const body = bindComponentBody(pluginId, component, execution)
  const render = markPluginSynchronousCallback((props: object) => createElement(body, props), null)
  return bindPluginCallbacks(pluginId, render, execution) as unknown as T
}

/** What a subclass of a plugin's class inherits: its members, run inside the plugin's identity. */
function fencePrototype(
  pluginId: string,
  prototype: object,
  execution: () => PersonalCredentialContext
): object {
  const fenced = Object.create(prototype)
  const bind = <F>(member: F): F => bindPluginCallbacks(pluginId, member, execution)
  for (
    let level: object | null = prototype;
    level && level !== Object.prototype;
    level = Object.getPrototypeOf(level)
  ) {
    for (const key of Reflect.ownKeys(level)) {
      if (key === "constructor" || Object.hasOwn(fenced, key)) continue
      const { value, get, set, enumerable } = Object.getOwnPropertyDescriptor(level, key)!
      const member = get || set ? { get: bind(get), set: bind(set) } : { value: bind(value) }
      if (get || set || typeof value === "function")
        Object.defineProperty(fenced, key, { ...member, enumerable, configurable: true })
    }
  }
  return fenced
}

/**
 * Fence callbacks contributed to Host registries, including factory results.
 * Plain data stays cloneable; class receivers and ordinary synchronous contracts
 * stay intact. Cold composite content handoffs await every producer before guest code. Render components are the plugin's own panel UI, not Host operations.
 * Specific dispatchers establish exact operation identity outside this fence;
 * a registry with no such provenance receives HOST_BACKGROUND.
 */
export function bindPluginCallbacks<T>(
  pluginId: string,
  value: T,
  execution: () => PersonalCredentialContext = () => dispatching.get(pluginId) ?? HOST_BACKGROUND,
  seen = new WeakMap<object, unknown>()
): T {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return value
  const object = value as object
  if (seen.has(object)) return seen.get(object) as T
  if (typeof value === "function") {
    // A callable facade can guard frozen callback properties too; a Proxy of
    // the original function cannot replace its non-configurable members.
    const facade = function () {}
    let prototypeExposed = false
    // Built when it is asked for: most callbacks are never extended.
    const exposePrototype = (key: PropertyKey) => {
      if (key !== "prototype" || prototypeExposed) return
      prototypeExposed = true
      const { prototype } = value as unknown as { prototype?: object }
      facade.prototype = prototype && fencePrototype(pluginId, prototype, execution)
    }
    const bound: typeof facade = new Proxy(facade, {
      get(target, key) {
        exposePrototype(key)
        if (["prototype", "caller", "arguments", "name", "length"].includes(String(key)))
          return Reflect.get(target, key, target)
        return bindPluginCallbacks(pluginId, Reflect.get(value, key, value), execution, seen)
      },
      ownKeys(target) {
        return [...new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(value)])]
      },
      getOwnPropertyDescriptor(target, key) {
        exposePrototype(key)
        const own = Reflect.getOwnPropertyDescriptor(target, key)
        if (own && !own.configurable) return own
        const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
        return descriptor && { ...descriptor, configurable: true }
      },
      apply(_target, receiver, args) {
        const context = execution()
        const snapshot = cachedPersonalDispatchFence(context)
        const instance = pluginExposure(pluginId)
        const synchronous = synchronousCallbacks.get(bound) ?? synchronousCallbacks.get(value)
        if (snapshot === undefined && synchronous) {
          // A synchronous contract cannot await the fence. Return the
          // registrar's declared refusal value now and warm the cache, so the
          // next call delivers on a known snapshot.
          void import("@/lib/execution/personal-egress")
            .then(async ({ personalEgressFenced }) => {
              await personalEgressFenced(context)
            })
            .catch(() => {
              /* Unverified content stays cold and is not delivered. */
            })
          return synchronous.neutral
        }
        const composite = personalOperationSources(context) || "personalSources" in context
        const deliver = () => {
          if (snapshot === true) instance.sources.add({ personalEgressBlocked: true })
          const result = withPluginExecutionContext(pluginId, context, () =>
            Reflect.apply(value, (receiver && callbackReceivers.get(receiver)) || receiver, args)
          )
          const wrapResult = (output: unknown) => {
            if (isValidElement(output) || synchronous?.neutral === null) return output
            if (output && typeof output === "object")
              for (const key of synchronous?.methods ?? []) {
                const method = Reflect.get(output, key)
                if (typeof method === "function") markPluginSynchronousCallback(method, undefined)
              }
            // Generator bodies execute on next(), after stream() has returned.
            const iterator = isIterator(output)
            return bindPluginCallbacks(pluginId, output, iterator ? () => context : execution)
          }
          return result && typeof (result as PromiseLike<unknown>).then === "function"
            ? Promise.resolve(result).then(wrapResult)
            : wrapResult(result)
        }
        if (snapshot === undefined) {
          const proof = explicitContentExposure(context).then((exposed) => {
            if (exposed) instance.sources.add({ personalEgressBlocked: true })
          })
          // Composite callbacks are content handoffs: resolve every opaque
          // producer before invoking guest code. Plain synchronous callbacks
          // retain their established return contract.
          if (composite) return proof.then(deliver)
          void proof.catch(() => {
            /* Missing proof is not exposure. */
          })
        }
        return deliver()
      },
      construct(_target, args, newTarget): object {
        const extended = newTarget !== bound
        const instance = withPluginExecutionContext(pluginId, execution(), () =>
          Reflect.construct(value, args, extended ? newTarget : value)
        )
        // A subclass puts its own private fields on what `super()` returns, and
        // finds the plugin's methods, fenced, on its prototype.
        return extended ? instance : bindPluginCallbacks(pluginId, instance, execution)
      },
    })
    callbackReceivers.set(bound, object)
    callbackExecutions.set(bound, execution)
    seen.set(object, bound)
    return bound as T
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null && !Array.isArray(value)) {
    // Platform objects are opaque. Plugin factory instances have prototype
    // methods; bind those with the real receiver (including private fields).
    if (
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof AbortSignal ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value)
    )
      return value
    const bound = new Proxy(object, {
      get(target, key) {
        const member = Reflect.get(target, key, target)
        if (typeof member !== "function")
          return bindPluginCallbacks(pluginId, member, execution, seen)
        const receiverBound = member.bind(target)
        callbackReceivers.set(receiverBound, member)
        const policy = synchronousCallbacks.get(member)
        if (policy) synchronousCallbacks.set(receiverBound, policy)
        return bindPluginCallbacks(pluginId, receiverBound, execution, seen)
      },
    })
    seen.set(object, bound)
    return bound as T
  }
  const bound = (Array.isArray(value) ? [] : Object.create(prototype)) as Record<
    PropertyKey,
    unknown
  >
  callbackReceivers.set(bound, object)
  callbackExecutions.set(bound, execution)
  seen.set(object, bound)
  let changed = false
  for (const key of Reflect.ownKeys(object)) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)!
    if (
      "value" in descriptor &&
      typeof descriptor.value === "function" &&
      ["render", "component", "Component"].includes(String(key))
    )
      callbackExecutions.set(descriptor.value, execution)
    if ("value" in descriptor && !["render", "component", "Component"].includes(String(key))) {
      const original = descriptor.value
      descriptor.value = bindPluginCallbacks(pluginId, original, execution, seen)
      changed ||= descriptor.value !== original
    }
    if (descriptor.get) {
      descriptor.get = bindPluginCallbacks(pluginId, descriptor.get, execution, seen)
      changed = true
    }
    if (descriptor.set) {
      descriptor.set = bindPluginCallbacks(pluginId, descriptor.set, execution, seen)
      changed = true
    }
    Object.defineProperty(bound, key, descriptor)
  }
  // Opaque Host proof objects are WeakMap keys. Never copy data-only arguments.
  if (!changed) seen.set(object, value)
  return changed ? (bound as T) : value
}

/** Wrap only plugin → Host arguments; Host API functions themselves confer no identity. */
export function bindPluginContextCallbacks<T extends object>(pluginId: string, api: T): T {
  const seen = new WeakMap<object, unknown>()
  const callbacks = new WeakMap<object, unknown>()
  const handles = new WeakMap<object, object>()
  const result = (value: unknown): unknown => {
    if (value && typeof (value as PromiseLike<unknown>).then === "function")
      return Promise.resolve(value).then(result)
    if (!value || (typeof value !== "object" && typeof value !== "function")) return value
    // Data-only objects include opaque Host proof keys and must keep identity.
    const hasMethods = (object: object, visited = new WeakSet<object>()): boolean => {
      if (visited.has(object)) return false
      visited.add(object)
      if (typeof object === "function") return true
      return Reflect.ownKeys(object).some((key) => {
        const member = Object.getOwnPropertyDescriptor(object, key)?.value
        return (
          typeof member === "function" ||
          (member &&
            typeof member === "object" &&
            [Object.prototype, null].includes(Object.getPrototypeOf(member)) &&
            hasMethods(member, visited))
        )
      })
    }
    return hasMethods(value as object) ? wrap(value as object) : value
  }
  const argsForHost = (args: unknown[]) =>
    args.map((arg) =>
      bindPluginCallbacks(
        pluginId,
        arg && (typeof arg === "object" || typeof arg === "function")
          ? (handles.get(arg as object) ?? arg)
          : arg,
        undefined,
        callbacks
      )
    )
  const wrap = (value: object): object => {
    if (seen.has(value)) return seen.get(value) as object
    const proxy = new Proxy(value, {
      apply(target, receiver, args) {
        return result(
          Reflect.apply(target as (...args: unknown[]) => unknown, receiver, argsForHost(args))
        )
      },
      get(target, key) {
        const member = Reflect.get(target, key, target)
        if (typeof member === "function") {
          if (seen.has(member)) return seen.get(member)
          const method: (...args: unknown[]) => unknown = new Proxy(member, {
            apply(_member, _receiver, args) {
              return result(Reflect.apply(member, target, argsForHost(args)))
            },
            construct(_member, args, newTarget): object {
              return result(
                Reflect.construct(
                  member,
                  argsForHost(args),
                  newTarget === method ? member : newTarget
                )
              ) as object
            },
          })
          seen.set(member, method)
          return method
        }
        return member &&
          typeof member === "object" &&
          [Object.prototype, null].includes(Object.getPrototypeOf(member))
          ? wrap(member)
          : member
      },
    })
    seen.set(value, proxy)
    handles.set(proxy, value)
    return proxy
  }
  return wrap(api) as T
}

/** Host job dispatch only. Persisted parent and exact root establish delegation,
 * never equal principal labels, an id prefix alone or plugin-supplied fields. */
export async function withPluginJobExecutionContext<T>(
  pluginId: string,
  jobId: string,
  task: () => Promise<T>
): Promise<T> {
  const context = { executionRunId: `execution:job:integration:${jobId}` }
  const parent = pluginExecutionContext(pluginId)
  if (!parent?.executionRunId || parent.executionRunId === context.executionRunId)
    return withPluginExecutionContext(pluginId, context, task)
  const { getDb } = await import("@/lib/db/schema")
  const { resolveExecutingRun } = await import("@/lib/execution/acting-authority")
  const db = getDb()
  const [job, child, parentRun] = await Promise.all([
    db.integrationActionJobs.get(jobId),
    resolveExecutingRun(undefined, context.executionRunId),
    resolveExecutingRun(parent.sessionId, parent.executionRunId),
  ])
  const current = pluginExecutionContext(pluginId)
  const parentBinding = [...(invocations.get(pluginId) ?? [])].find(
    (item) => contextKey(item) === contextKey(parent)
  )
  if (
    getDb() === db &&
    job?.pluginId === pluginId &&
    job.status === "running" &&
    child?.kind === "job" &&
    child.sourceId === `integration:${jobId}` &&
    parentRun &&
    child.parentRunId === parentRun.id &&
    child.actingIdentity?.rootRunId &&
    child.actingIdentity.rootRunId === parentRun.actingIdentity?.rootRunId &&
    current &&
    contextKey(current) === contextKey(parent) &&
    parentBinding
  ) {
    return bindPluginExecutionContext(
      pluginId,
      copyPersonalOperation(parent, context),
      task,
      new Set([...(delegatedAncestors.get(parentBinding) ?? []), contextKey(parent)])
    )
  }
  return withPluginExecutionContext(pluginId, context, task)
}

/** An opaque Host API read, not a plugin-supplied outside-run flag. */
export interface PluginCredentialAccess {
  readonly __pluginCredentialAccess: unique symbol
}
const accesses = new WeakMap<
  object,
  {
    pluginId: string
    context?: PersonalCredentialContext
    assertConsumerAccess?: (ref: string) => Promise<void>
  }
>()

export function createPluginCredentialAccess(
  pluginId: string,
  assertConsumerAccess?: (ref: string) => Promise<void>
): PluginCredentialAccess {
  const proof = {} as PluginCredentialAccess
  accesses.set(proof, { pluginId, context: pluginExecutionContext(pluginId), assertConsumerAccess })
  return proof
}

export function readPluginCredentialAccess(proof: PluginCredentialAccess) {
  return accesses.get(proof)
}

/** Only Host dispatch binding determines whether a command is inside a run. */
export async function withPluginCommandExecution<T>(
  pluginId: string,
  context: object | undefined,
  task: () => Promise<T>
): Promise<T> {
  const bound = hostCommandExecution(context) ?? pluginDispatchContext(pluginId)
  return withPluginExecutionContext(pluginId, bound ?? HOST_BACKGROUND, task)
}

// The promoted SlashCommand IPC passes the same Host-created context object
// through dispatch. A public context field cannot reproduce this association.
const commandExecutions = new WeakMap<
  object,
  Pick<PersonalCredentialContext, "sessionId" | "executionRunId">
>()
export function hostCommandExecution(context: object | undefined) {
  return context ? commandExecutions.get(context) : undefined
}
export async function withHostCommandExecution<T>(
  context: object,
  execution: Pick<PersonalCredentialContext, "sessionId" | "executionRunId">,
  task: () => Promise<T>
): Promise<T> {
  commandExecutions.set(context, {
    sessionId: execution.sessionId,
    executionRunId: execution.executionRunId ?? "",
  })
  try {
    return await task()
  } finally {
    commandExecutions.delete(context)
  }
}
