/**
 * Structural sharing for plain JSON values.
 *
 * A row read back from storage is a fresh object graph even when nothing in it
 * changed. Handing it to subscribers as it is re-runs every memo and effect
 * keyed on a part of it.
 */

type Container = Record<string, unknown> | unknown[]

function isContainer(value: unknown): value is Container {
  // By tag, not prototype: a structured clone may come from another realm.
  return Array.isArray(value) || Object.prototype.toString.call(value) === "[object Object]"
}

function idOf(value: unknown): string | undefined {
  const id = isContainer(value) && !Array.isArray(value) ? value.id : undefined
  return typeof id === "string" ? id : undefined
}

/**
 * What each entry of `next` is compared with. Rows with an id are matched by
 * it, so adding or removing one keeps the identity of the others.
 */
function counterpartOf(previous: Container): (key: string, value: unknown) => unknown {
  if (!Array.isArray(previous)) return (key) => previous[key]
  let byId: Map<string, unknown> | undefined
  return (key, value) => {
    const sameIndex = previous[Number(key)]
    const id = idOf(value)
    if (id === undefined || idOf(sameIndex) === id) return sameIndex
    byId ??= new Map(previous.map((entry) => [idOf(entry) ?? "", entry]))
    return byId.get(id)
  }
}

/**
 * `next`, with every part whose content equals the matching part of `previous`
 * replaced by that part. Returns `previous` itself when nothing changed and
 * never mutates either value.
 */
export function shareUnchanged<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next
  if (!isContainer(previous) || !isContainer(next)) return next
  if (Array.isArray(previous) !== Array.isArray(next)) return next

  const keys = Object.keys(next)
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const counterpart = counterpartOf(previous)
  let unchanged = keys.length === Object.keys(previous).length
  let shared: Record<string, unknown> | undefined
  for (const key of keys) {
    const value = shareUnchanged(counterpart(key, after[key]), after[key])
    if (!Object.is(value, before[key]) || !Object.hasOwn(before, key)) unchanged = false
    if (Object.is(value, after[key])) continue
    shared ??= (Array.isArray(next) ? [...next] : { ...next }) as Record<string, unknown>
    shared[key] = value
  }
  if (unchanged) return previous as T
  return (shared ?? next) as T
}
