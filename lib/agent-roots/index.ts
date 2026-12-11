/**
 * Where Claude Code / Codex / OpenCode / Pi / Gemini / Continue / Cursor keep
 * their config and data trees on this host.
 *
 * Every importer in the app — sessions (`lib/session-import/`), MCP
 * (`lib/mcp/config-adapters/`), subagents (`lib/agents/subagent-importers/`),
 * skills, memory (`lib/memory/external/`), settings (`lib/settings-import/`)
 * and commands (`lib/commands-import/`) — needs the same answer, and each of
 * those trees is relocatable by an environment variable that the renderer
 * cannot read. So the resolution happens once in Rust
 * (`src-tauri/src/agents/paths.rs:vendor_roots`, exposed as
 * `agent_vendor_roots`) and is cached here.
 *
 * Before this module existed, `lib/session-import/adapters/codex.ts` claimed
 * in a comment to honour `$CODEX_HOME` while hard-coding `<home>/.codex`.
 *
 * The pure {@link vendorRootsFromHome} fallback keeps web mode, the CLI, and
 * unit tests working without the desktop IPC.
 */

import { joinPath, stripTrailingSep } from "@/lib/agents/instructions/paths"
import type { ExternalPlatform } from "@/lib/memory/external/types"
import { detectPlatform, resolveHome } from "@/lib/memory/external/home"
import type { VendorRoots } from "@cognia/plugin-contract/lib/agent-roots/index"
export type { VendorRoots } from "@cognia/plugin-contract/lib/agent-roots/index"

/** All roots unresolvable — what web mode gets, and the shape of a failed IPC. */
export const EMPTY_VENDOR_ROOTS: VendorRoots = {
  claudeConfigDir: "",
  codexHome: "",
  opencodeConfigDir: "",
  opencodeDataDir: "",
  opencodePlatformDataDir: "",
  piAgentDir: "",
  piSessionDir: "",
  ompAgentDir: "",
  ompSessionDir: "",
  geminiDir: "",
  continueDir: "",
  cursorDir: "",
}

/** True when at least one vendor tree is locatable. */
export function hasAnyVendorRoot(roots: VendorRoots): boolean {
  return Object.values(roots).some((v) => typeof v === "string" && v.length > 0)
}

/**
 * The environment variables that relocate a vendor tree. Named exactly as the
 * vendors document them so a reader can grep either way.
 */
export interface VendorRootEnv {
  CLAUDE_CONFIG_DIR?: string
  CODEX_HOME?: string
  XDG_CONFIG_HOME?: string
  /** Replaces OpenCode's global config directory outright (OpenCode 2). */
  OPENCODE_CONFIG_DIR?: string
  XDG_DATA_HOME?: string
  PI_CODING_AGENT_DIR?: string
  PI_CODING_AGENT_SESSION_DIR?: string
  PI_CONFIG_DIR?: string
  OMP_PROFILE?: string
  PI_PROFILE?: string
  /** Windows roaming app data; only consulted when `platform === "windows"`. */
  APPDATA?: string
}

/** A non-blank env value, trimmed — mirrors `paths.rs:env_path`. */
function envDir(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? stripTrailingSep(trimmed) : null
}

function safeOmpSegment(value: string | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed || trimmed.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) return null
  return trimmed
}

const WINDOWS_RESERVED_PROFILE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function safeOmpProfile(value: string | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed || trimmed === "default") return null
  if (trimmed.includes("\0") || /[\\/]/.test(trimmed) || trimmed.includes("..")) return null
  if (trimmed.endsWith(".") || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(trimmed)) return null
  if (WINDOWS_RESERVED_PROFILE.test(trimmed)) return null
  return trimmed
}

function resolveOmpProfile(env: VendorRootEnv): string | null {
  const primary = env.OMP_PROFILE?.trim()
  if (primary) return safeOmpProfile(primary)
  return safeOmpProfile(env.PI_PROFILE)
}

/**
 * Pure resolution of the vendor roots from a home dir + an environment.
 * MUST stay in sync with `src-tauri/src/agents/paths.rs:vendor_roots_from`,
 * which is what the desktop actually uses; this implementation serves the
 * standalone CLI (which passes `process.env`), web mode, and tests.
 */
export function vendorRootsFromEnv(
  home: string | undefined,
  env: VendorRootEnv = {},
  platform: ExternalPlatform = "linux"
): VendorRoots {
  const base = home ? stripTrailingSep(home) : ""
  const xdgConfig = envDir(env.XDG_CONFIG_HOME)
  const xdgData = envDir(env.XDG_DATA_HOME)
  // OpenCode's data directory falls back to %APPDATA% on Windows. Its config
  // directory does not: OpenCode 2 reads `$XDG_CONFIG_HOME` or
  // `<home>/.config` on every OS (`packages/util/src/global-roots.ts`).
  const appData =
    platform === "windows"
      ? (envDir(env.APPDATA) ?? (base ? joinPath(base, "AppData/Roaming") : null))
      : null
  const under = (dir: string | null, rel: string): string =>
    dir ? joinPath(dir, "opencode") : base ? joinPath(base, rel) : ""
  const platformData =
    platform === "windows"
      ? appData
      : platform === "macos" && base
        ? joinPath(base, "Library/Application Support")
        : (xdgData ?? (base ? joinPath(base, ".local/share") : null))

  // Pi is home-relative on every OS (no XDG/APPDATA convention), and the
  // session tree hangs off whatever the agent dir resolves to unless it is
  // separately overridden.
  const piOverride = envDir(env.PI_CODING_AGENT_DIR)
  const piSessionOverride = envDir(env.PI_CODING_AGENT_SESSION_DIR)
  const piAgentDir = piOverride ?? (base ? joinPath(base, ".pi/agent") : "")
  const piSessionDir = piSessionOverride ?? (piAgentDir ? joinPath(piAgentDir, "sessions") : "")

  // OMP resolves `<home>/${PI_CONFIG_DIR:-.omp}`, with `$OMP_PROFILE` (taking
  // precedence even when explicitly `"default"`) or `$PI_PROFILE` selecting
  // `<configRoot>/profiles/<profile>/agent`, else `$PI_CODING_AGENT_DIR`,
  // else `<configRoot>/agent`. When `$XDG_DATA_HOME` is set and neither
  // `$PI_CODING_AGENT_SESSION_DIR` nor an unprofiled `$PI_CODING_AGENT_DIR`
  // overrides it, OMP stores sessions under `$XDG_DATA_HOME/omp/[profiles/<p>/]sessions`.
  const ompConfigName = safeOmpSegment(env.PI_CONFIG_DIR) ?? ".omp"
  const ompProfile = resolveOmpProfile(env)
  const ompConfigRoot = base ? joinPath(base, ompConfigName) : ""
  const ompAgentDir = ompProfile
    ? ompConfigRoot
      ? joinPath(ompConfigRoot, `profiles/${ompProfile}/agent`)
      : ""
    : (piOverride ?? (ompConfigRoot ? joinPath(ompConfigRoot, "agent") : ""))
  const ompXdgSessions =
    xdgData && (ompProfile !== null || !piOverride)
      ? joinPath(xdgData, ompProfile ? `omp/profiles/${ompProfile}/sessions` : "omp/sessions")
      : null
  const ompSessionDir =
    piSessionOverride ?? ompXdgSessions ?? (ompAgentDir ? joinPath(ompAgentDir, "sessions") : "")

  return {
    claudeConfigDir: envDir(env.CLAUDE_CONFIG_DIR) ?? (base ? joinPath(base, ".claude") : ""),
    codexHome: envDir(env.CODEX_HOME) ?? (base ? joinPath(base, ".codex") : ""),
    opencodeConfigDir: envDir(env.OPENCODE_CONFIG_DIR) ?? under(xdgConfig, ".config/opencode"),
    opencodeDataDir: under(xdgData ?? appData, ".local/share/opencode"),
    opencodePlatformDataDir: under(platformData, ".local/share/opencode"),
    piAgentDir,
    piSessionDir,
    ompAgentDir,
    ompSessionDir,
    // Home-relative on every OS; see the field docs for why no env override.
    geminiDir: base ? joinPath(base, ".gemini") : "",
    continueDir: base ? joinPath(base, ".continue") : "",
    cursorDir: base ? joinPath(base, ".cursor") : "",
  }
}

/**
 * Environment-free fallback: derive the roots from a home directory alone.
 * Cannot see `$CODEX_HOME` and friends — only the Rust resolver (or the CLI
 * via {@link vendorRootsFromEnv}) can, which is why {@link resolveVendorRoots}
 * prefers the IPC answer.
 */
export function vendorRootsFromHome(
  home: string | undefined,
  platform: ExternalPlatform = "linux",
  appData?: string
): VendorRoots {
  return vendorRootsFromEnv(home, { APPDATA: appData }, platform)
}

/** Narrow an untrusted IPC payload to {@link VendorRoots}. */
function asVendorRoots(value: unknown): VendorRoots | null {
  if (!value || typeof value !== "object") return null
  const v = value as Record<string, unknown>
  const read = (key: keyof VendorRoots): string =>
    typeof v[key] === "string" ? stripTrailingSep(v[key] as string) : ""
  const roots: VendorRoots = {
    claudeConfigDir: read("claudeConfigDir"),
    codexHome: read("codexHome"),
    opencodeConfigDir: read("opencodeConfigDir"),
    opencodeDataDir: read("opencodeDataDir"),
    piAgentDir: read("piAgentDir"),
    piSessionDir: read("piSessionDir"),
    ompAgentDir: read("ompAgentDir"),
    ompSessionDir: read("ompSessionDir"),
    geminiDir: read("geminiDir"),
    continueDir: read("continueDir"),
    cursorDir: read("cursorDir"),
  }
  const platformDataDir = read("opencodePlatformDataDir")
  if (platformDataDir) roots.opencodePlatformDataDir = platformDataDir
  return hasAnyVendorRoot(roots) ? roots : null
}

import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"

export interface ResolveVendorRootsDeps {
  /** Override the IPC call (tests / CLI). */
  call?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
  /** Override home resolution (tests / web). */
  homeDir?: () => Promise<string | null>
  /** Override OS-family detection (tests). */
  platform?: ExternalPlatform
  /**
   * Resolve roots from THIS local desktop machine (`localTransport`) instead of
   * the routed execution host. Required for local desktop history scanners so
   * pairing with a remote Host never hands remote paths to local `session_import_fs` (A18).
   */
  local?: boolean
}

const cachedByScope = new Map<string, Promise<VendorRoots>>()

async function resolveUncached(deps: ResolveVendorRootsDeps): Promise<VendorRoots> {
  // Desktop: the only place that can see the environment variables.
  try {
    const call =
      deps.call ??
      (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
        const mod = await import("@/lib/tauri")
        const chosen = deps.local && mod.localTransport ? mod.localTransport : mod.transport
        return chosen.call<T>(command, args)
      })
    const roots = asVendorRoots(await call<unknown>("agent_vendor_roots"))
    if (roots) return roots
  } catch {
    // Not on desktop, or the command isn't available — fall through.
  }
  const home = await (deps.homeDir ? deps.homeDir() : resolveHome())
  if (!home) return { ...EMPTY_VENDOR_ROOTS }
  return vendorRootsFromHome(home, deps.platform ?? detectPlatform())
}

/**
 * Resolve (and cache per runtime scope) the vendor roots. A failed resolution
 * is NOT cached so a later call can retry, and switching between local desktop
 * and a paired Host never serves another target's roots (A18).
 */
export async function resolveVendorRoots(deps: ResolveVendorRootsDeps = {}): Promise<VendorRoots> {
  // Explicit deps mean "don't touch (or poison) the shared cache".
  if (deps.call || deps.homeDir || deps.platform) return resolveUncached(deps)
  const scopeKey = deps.local ? "__local__" : getRuntimeTargetScopeKey()
  let pending = cachedByScope.get(scopeKey)
  if (!pending) {
    pending = resolveUncached(deps).then((roots) => {
      if (!hasAnyVendorRoot(roots)) cachedByScope.delete(scopeKey)
      return roots
    })
    cachedByScope.set(scopeKey, pending)
  }
  return pending
}

/** Drop the memoized roots. Tests only. */
export function __resetVendorRootsCacheForTesting(): void {
  cachedByScope.clear()
}
