// Logger bridge for `@cognia/web-search`.
// Routes through the host-installed structured logger (`setWebSearchRuntimeAdapters`)
// so entries pass redaction, per-module levels, and `/logs` transports. Falls back
// to console only when the package is invoked standalone outside a host.

import { getWebSearchLogger } from "./runtime-adapters"

type Meta = unknown

function toData(meta: Meta): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined
  if (meta && typeof meta === "object" && !Array.isArray(meta) && !(meta instanceof Error)) {
    return meta as Record<string, unknown>
  }
  return { detail: meta }
}

export const log = {
  warn(message: string, meta?: Meta) {
    const host = getWebSearchLogger().warn
    if (host) {
      host(message, toData(meta))
      return
    }
    if (meta !== undefined) console.warn(`[search] ${message}`, meta)
    else console.warn(`[search] ${message}`)
  },
  error(message: string, meta?: Meta, data?: Record<string, unknown>) {
    const host = getWebSearchLogger().error
    if (host) {
      if (meta instanceof Error) host(message, meta, data)
      else host(message, undefined, { ...toData(meta), ...data })
      return
    }
    if (meta !== undefined) console.error(`[search] ${message}`, meta)
    else console.error(`[search] ${message}`)
  },
  info(message: string, meta?: Meta) {
    const host = getWebSearchLogger().info
    if (host) {
      host(message, toData(meta))
      return
    }
    if (meta !== undefined) console.info(`[search] ${message}`, meta)
    else console.info(`[search] ${message}`)
  },
  debug(message: string, meta?: Meta) {
    const host = getWebSearchLogger().debug
    if (host) {
      host(message, toData(meta))
      return
    }
    if (meta !== undefined) console.debug(`[search] ${message}`, meta)
    else console.debug(`[search] ${message}`)
  },
}
