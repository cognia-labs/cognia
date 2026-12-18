"use client"

/**
 * React face of `lib/plugin/bridge/plugin-media`: turns one media reference
 * from a plugin (gallery screenshot, README image, video or audio) into a URL
 * the webview can load under the desktop CSP.
 *
 * Local and built-in sources load as soon as they mount. A remote source is
 * the anti-tracking case: it starts `blocked` and is fetched only after the
 * caller's placeholder calls `load()` (or when the caller opts into
 * `remote: "load"`). `load()` also retries a source that ended in `error`.
 *
 * Every `blob:` URL is revoked when the source changes or the component
 * unmounts, and a result that arrives for a source no longer shown is revoked
 * on arrival instead of being rendered.
 */

import { useCallback, useEffect, useMemo, useState } from "react"

import {
  classifyMediaSource,
  fetchRemoteMedia,
  mediaKindFromPath,
  PluginMediaError,
  readPluginMedia,
  toPluginMediaError,
  type PluginMediaHandle,
  type PluginMediaSourceClass,
} from "@/lib/plugin/bridge/plugin-media"

export type PluginMediaStatus = "idle" | "loading" | "ready" | "blocked" | "error"

export interface UsePluginMediaOptions {
  pluginId?: string | null
  /** The plugin's install root, so plugin-relative sources resolve. */
  pluginRoot?: string | null
  /** `deferred` keeps a remote source blocked until `load()`. */
  remote: "deferred" | "load"
}

export interface PluginMediaState {
  status: PluginMediaStatus
  url?: string
  mime?: string
  error?: PluginMediaError
  /** Load a blocked remote source, or retry one that failed. */
  load(): void
}

interface Settled {
  attempt: string
  status: "ready" | "error"
  url?: string
  mime?: string
  error?: PluginMediaError
}

function inlineMime(source: string): string {
  return /^data:([^;,]+)/i.exec(source)?.[1]?.toLowerCase() ?? ""
}

function startLoad(
  source: string,
  classification: PluginMediaSourceClass,
  pluginId: string | null | undefined,
  pluginRoot: string | null | undefined
): Promise<PluginMediaHandle> {
  if (classification === "remote") return fetchRemoteMedia(source)
  if (!pluginId || !pluginRoot) {
    return Promise.reject(
      new PluginMediaError("invalid_source", "a plugin media path needs a plugin id and root")
    )
  }
  const kind = mediaKindFromPath(source)
  return readPluginMedia({
    pluginId,
    pluginPath: pluginRoot,
    entry: source,
    ...(kind ? { kind } : {}),
  })
}

export function usePluginMedia(
  source: string | null,
  { pluginId, pluginRoot, remote }: UsePluginMediaOptions
): PluginMediaState {
  const key = source === null ? null : `${pluginId ?? ""}\0${pluginRoot ?? ""}\0${source}`
  const classification = useMemo(
    () => (source === null ? null : classifyMediaSource(source, pluginRoot)),
    [source, pluginRoot]
  )
  const [request, setRequest] = useState<{ key: string; nonce: number } | null>(null)
  const [settled, setSettled] = useState<Settled | null>(null)

  const nonce = request && request.key === key ? request.nonce : 0
  const requested =
    classification === "local" ||
    classification === "builtin" ||
    (classification === "remote" && (remote === "load" || nonce > 0))
  const attempt = key !== null && requested ? `${key}\u0001${nonce}` : null

  useEffect(() => {
    if (attempt === null || source === null || classification === null) return
    let cancelled = false
    let handle: PluginMediaHandle | null = null
    void startLoad(source, classification, pluginId, pluginRoot).then(
      (loaded) => {
        if (cancelled) {
          loaded.revoke()
          return
        }
        handle = loaded
        setSettled({ attempt, status: "ready", url: loaded.url, mime: loaded.mime })
      },
      (error: unknown) => {
        if (!cancelled) setSettled({ attempt, status: "error", error: toPluginMediaError(error) })
      }
    )
    return () => {
      cancelled = true
      handle?.revoke()
    }
  }, [attempt, source, classification, pluginId, pluginRoot])

  const invalidError = useMemo(
    () =>
      classification === "invalid"
        ? new PluginMediaError("invalid_source", "this media reference cannot be loaded")
        : undefined,
    [classification]
  )

  const current = settled && settled.attempt === attempt ? settled : null
  let state: Omit<PluginMediaState, "load">
  if (source === null || classification === null) {
    state = { status: "idle" }
  } else if (classification === "invalid") {
    state = { status: "error", error: invalidError }
  } else if (classification === "inline") {
    state = { status: "ready", url: source.trim(), mime: inlineMime(source.trim()) }
  } else if (!requested) {
    state = { status: "blocked" }
  } else if (current) {
    state =
      current.status === "ready"
        ? { status: "ready", url: current.url, mime: current.mime }
        : { status: "error", error: current.error }
  } else {
    state = { status: "loading" }
  }

  const canLoad =
    key !== null &&
    (classification === "remote" || classification === "local" || classification === "builtin") &&
    (state.status === "blocked" || state.status === "error")
  const load = useCallback(() => {
    if (!canLoad || key === null) return
    setRequest((previous) => ({
      key,
      nonce: (previous && previous.key === key ? previous.nonce : 0) + 1,
    }))
  }, [canLoad, key])

  return { ...state, load }
}
