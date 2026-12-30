/**
 * Shared path guards for bridges that read plugin-contributed files at
 * enable time (themes, grammars, icon themes, snippets). Extracted from
 * themes-bridge (W5.1) so every asset bridge applies the same traversal
 * defense.
 */

import { getPluginPathViolations, resolvePluginPath } from "@/lib/plugin/core/plugin-path"
import { stagedBuiltinAssetUrl } from "@/lib/plugin/core/browser-builtin-assets"
import { readTextFile } from "@/lib/file/file-operations"
import { isTauri } from "@/lib/platform/detect"
import productProfile from "@/lib/plugin/distribution/product-profile.json"

const BROWSER_BUILTIN_RESOURCE_IDS: ReadonlySet<string> = new Set(
  productProfile.browser.map((entry) => entry.id)
)

function hasBuiltInResourceRoot(pluginId: string): boolean {
  if (!BROWSER_BUILTIN_RESOURCE_IDS.has(pluginId)) return false
  if (
    process.env.NEXT_PUBLIC_E2E === "1" &&
    typeof window !== "undefined" &&
    window.location.pathname === "/e2e/plugin-ui-surfaces"
  ) {
    return pluginId === "ui-surface-reference"
  }
  return pluginId !== "ui-surface-reference" || process.env.NEXT_PUBLIC_E2E === "1"
}

/** Reject paths that cannot be confined to the plugin root. */
export function isUnsafeRelativePath(path: string): boolean {
  return getPluginPathViolations(path).length > 0
}

export function joinPluginPath(baseDir: string, relative: string): string {
  return resolvePluginPath(baseDir, relative)
}

/**
 * Browser built-ins live in the JavaScript bundle, so their binary assets
 * cannot be read from the synthetic `builtin://` install root. Public assets
 * mirror the plugin directory under `/plugins/<pluginId>/`; segment encoding
 * keeps the returned URL loadable without relaxing the traversal guard.
 */
export function publicBuiltinAssetUrl(pluginId: string, relative: string): string {
  // `.` segments are dropped rather than encoded: VS Code manifests write
  // paths as `./dist/theme.json`, and the mirror URL must name the file itself.
  const encodedPath = relative
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".")
    .map(encodeURIComponent)
    .join("/")
  const encodedPluginId = encodeURIComponent(pluginId)
  return hasBuiltInResourceRoot(pluginId)
    ? stagedBuiltinAssetUrl(`/_cognia/builtin-plugins/${encodedPluginId}/resources/${encodedPath}`)
    : `/plugins/${encodedPluginId}/${encodedPath}`
}

/** Resolve gallery images against package resources, keeping identity icons separate. */
export function publicBuiltinScreenshotUrl(
  pluginId: string,
  candidate: string
): string | undefined {
  if (/^(?:https?:|data:|blob:)/i.test(candidate)) return candidate
  const mirror = `/plugins/${encodeURIComponent(pluginId)}/`
  if (candidate.startsWith("/plugins/") && !candidate.startsWith(mirror)) return undefined
  if (candidate.startsWith("/") && !candidate.startsWith(mirror)) return candidate
  try {
    const relative = decodeURIComponent(
      candidate.startsWith(mirror) ? candidate.slice(mirror.length) : candidate
    )
    if (isUnsafeRelativePath(relative)) return undefined
    return publicBuiltinAssetUrl(pluginId, relative)
  } catch {
    return undefined
  }
}

/**
 * Read a text asset of a browser built-in from its public mirror.
 *
 * `builtin://<id>` is a synthetic install root with nothing behind it: the
 * browser `fetch` rejects the scheme outright, and on the desktop
 * `@tauri-apps/plugin-fs` has no file at that path either. The mirror under
 * `/plugins/<id>/` is part of the static export (`out/`), so the same
 * same-origin read works in the browser, in the Tauri webview (frontendDist)
 * and in the Capacitor webview (webDir) alike. The URL is always scoped to the
 * caller's own plugin id, so a built-in cannot read another plugin's mirror.
 */
async function readPublicBuiltinText(pluginId: string, relative: string): Promise<string> {
  const url = publicBuiltinAssetUrl(pluginId, relative)
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} reading built-in plugin asset ${url}`)
  }
  return response.text()
}

/** Read a plugin-owned asset through the native no-follow boundary when available. */
export async function readContainedPluginFile(
  pluginId: string,
  baseDir: string,
  relative: string
): Promise<string> {
  if (isUnsafeRelativePath(relative)) {
    throw new Error(`unsafe plugin path "${relative}"`)
  }
  if (baseDir.startsWith("builtin://")) {
    return readPublicBuiltinText(pluginId, relative)
  }
  // No `builtin://` re-check: the early return above already took that branch.
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    return invoke<string>("plugin_read_entry", {
      pluginId,
      pluginPath: baseDir,
      entry: relative,
    })
  }
  return readTextFile(joinPluginPath(baseDir, relative))
}

/** Maximum byte size for a plugin identity/provider icon read via IPC (256 KiB). */
export const MAX_PLUGIN_ICON_BYTES = 256 * 1024

const ICON_IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
  ico: "image/x-icon",
}

const MAX_ICON_CACHE_ENTRIES = 256
const iconDataUrlCache = new Map<string, Promise<string | null>>()
const iconDataUrlResolvedCache = new Map<string, string>()
let iconCacheVersion = 0
const iconCacheListeners = new Set<() => void>()

export function subscribePluginIconCache(listener: () => void): () => void {
  iconCacheListeners.add(listener)
  return () => {
    iconCacheListeners.delete(listener)
  }
}

export function getPluginIconCacheVersion(): number {
  return iconCacheVersion
}

function notifyIconCacheCleared(): void {
  iconCacheVersion += 1
  for (const listener of [...iconCacheListeners]) {
    try {
      listener()
    } catch {
      /* Isolate failing subscribers. */
    }
  }
}

function iconCacheKey(pluginId: string, pluginRoot: string, entry: string): string {
  return `${pluginId}\0${pluginRoot}\0${entry}`
}

/** Synchronous cache lookup for already-loaded plugin icon data URLs (avoids mount flicker). */
export function getCachedPluginIconDataUrl(
  pluginId: string,
  pluginRoot: string,
  entry: string
): string | null {
  return iconDataUrlResolvedCache.get(iconCacheKey(pluginId, pluginRoot, entry)) ?? null
}

/** Drop cached icon data URLs (for one plugin on disable/uninstall, or all in tests). */
export function clearPluginIconDataUrlCache(pluginId?: string): void {
  if (!pluginId) {
    iconDataUrlCache.clear()
    iconDataUrlResolvedCache.clear()
    notifyIconCacheCleared()
    return
  }
  const prefix = `${pluginId}\0`
  let cleared = false
  for (const key of [...iconDataUrlCache.keys()]) {
    if (key.startsWith(prefix)) {
      iconDataUrlCache.delete(key)
      cleared = true
    }
  }
  for (const key of [...iconDataUrlResolvedCache.keys()]) {
    if (key.startsWith(prefix)) {
      iconDataUrlResolvedCache.delete(key)
      cleared = true
    }
  }
  if (cleared) notifyIconCacheCleared()
}

/**
 * Load a plugin-owned image icon as a CSP-safe `data:image/...;base64,...` URL
 * (on Tauri) or public mirror URL (for `builtin://`), with a hard 256 KiB cap
 * enforced in Rust and an in-memory deduplicating cache.
 */
export function loadPluginIconDataUrl(
  pluginId: string,
  pluginRoot: string,
  entry: string
): Promise<string | null> {
  const ext = entry.split(".").pop()?.toLowerCase()
  const mime = ext ? ICON_IMAGE_MIME_TYPES[ext] : undefined
  if (!mime || isUnsafeRelativePath(entry)) {
    return Promise.resolve(null)
  }
  const key = iconCacheKey(pluginId, pluginRoot, entry)
  const cached = iconDataUrlCache.get(key)
  if (cached) return cached

  if (iconDataUrlCache.size >= MAX_ICON_CACHE_ENTRIES) {
    const oldest = iconDataUrlCache.keys().next().value
    if (oldest !== undefined) {
      iconDataUrlCache.delete(oldest)
      iconDataUrlResolvedCache.delete(oldest)
    }
  }

  const pending = readContainedPluginAsset(pluginId, pluginRoot, entry, mime, {
    maxBytes: MAX_PLUGIN_ICON_BYTES,
  })
    .then((url) => {
      if (iconDataUrlCache.get(key) !== pending) return null
      if (url.startsWith("data:image/") || url.startsWith("/")) {
        iconDataUrlResolvedCache.set(key, url)
        return url
      }
      iconDataUrlCache.delete(key)
      return null
    })
    .catch(() => {
      if (iconDataUrlCache.get(key) === pending) iconDataUrlCache.delete(key)
      return null
    })

  iconDataUrlCache.set(key, pending)
  return pending
}

/** Resolve a binary asset through the same native no-follow read operation. */
export async function readContainedPluginAsset(
  pluginId: string,
  baseDir: string,
  relative: string,
  mime = "application/octet-stream",
  options?: { maxBytes?: number }
): Promise<string> {
  if (isUnsafeRelativePath(relative)) {
    throw new Error(`unsafe plugin path "${relative}"`)
  }
  if (baseDir.startsWith("builtin://")) {
    return publicBuiltinAssetUrl(pluginId, relative)
  }
  // No `builtin://` re-check: the early return above already took that branch.
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    const base64 = await invoke<string>("plugin_read_entry_base64", {
      pluginId,
      pluginPath: baseDir,
      entry: relative,
      ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    })
    return `data:${mime};base64,${base64}`
  }
  return joinPluginPath(baseDir, relative)
}
