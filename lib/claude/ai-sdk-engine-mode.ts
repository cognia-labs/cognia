import type { AppSettings, ChatSession, SendOptions } from "@cognia/agent-config-types"
import {
  resolveEngineModeForLane,
  type AiSdkEngineMode,
  type RuntimeMeterPricingPerToken,
} from "@cognia/agent-contracts/engine-mode"
import type { ModelPricing } from "@cognia/provider-types/provider"
import { namespaced } from "@/lib/settings/builtin-tools"

export function aiSdkEngineMode(input: {
  runtime: string
  session: Pick<ChatSession, "kind" | "engineMode"> | null | undefined
  settings: Pick<AppSettings, "aiSdkRuntime"> | null | undefined
  otherSurface: boolean
}): AiSdkEngineMode | undefined {
  const { runtime, session, settings, otherSurface } = input
  if (runtime !== "ai-sdk" || otherSurface || !session || (session.kind ?? "direct") !== "direct")
    return undefined
  const preferences = settings?.aiSdkRuntime
  return preferences?.minimalDisabled
    ? "enhanced"
    : resolveEngineModeForLane("ai-sdk", session.engineMode, preferences?.engineMode)
}

/** Desired residency only. The sidecar still intersects it with the registered tools. */
export function resolveAiSdkMinimalSurface(
  opts: SendOptions,
  turn: { interactive: boolean; scratch: boolean; readOnly: boolean; sandboxed: boolean }
): string[] {
  if (opts.toolSurface === "none") return []
  const allowed = opts.allowedTools && new Set(opts.allowedTools)
  const denied = new Set(opts.disallowedTools)
  const pins: string[] = []
  const pin = (name: string, pluginId?: string) => {
    if (pluginId && !opts.pluginTools?.some((t) => t.name === name && t.pluginId === pluginId))
      return
    const aliases = [name, pluginId ? `mcp__cognia-plugin-tools__${name}` : namespaced(name)]
    // Core file identities also accept Claude spellings on the AI SDK rail.
    if (!pluginId && name !== "prune_context")
      aliases.push(name.charAt(0).toUpperCase() + name.slice(1))
    if (aliases.some((alias) => denied.has(alias))) return
    if (!allowed || aliases.some((alias) => allowed.has(alias))) pins.push(name)
  }
  const sandbox = (name: string) => pin(name, "cognia-sandboxed-tools")
  const readOnly = turn.readOnly || opts.permissionMode === "plan"
  const remote = turn.scratch || (turn.sandboxed && !opts.builtinProcessSandbox)
  const core = !turn.scratch && opts.builtinTools?.coreFiles !== false
  if (remote) {
    if (!readOnly) sandbox("sandbox_bash")
    sandbox("sandbox_text_editor")
  } else if (core) {
    if (!readOnly) pin("bash")
    pin("read")
  }
  if (readOnly) {
    if (core) {
      if (remote) pin("read")
      pin("grep")
      pin("glob")
    }
  } else if (turn.sandboxed || turn.scratch) {
    sandbox("sandbox_edit")
    sandbox("sandbox_write")
  } else if (core) {
    pin("edit")
    pin("write")
  }
  if (turn.interactive) pin("ask_user", "cognia-ask-user")
  pin("prune_context")
  return pins
}

/** Only quote cost when both base rates are known. A published zero is valid. */
export function runtimeTokenRates(
  price: Partial<ModelPricing> | null
): RuntimeMeterPricingPerToken | undefined {
  const valid = (v: number | undefined): v is number =>
    v !== undefined && Number.isFinite(v) && v >= 0
  if (!price || !valid(price.promptPer1M) || !valid(price.completionPer1M)) return undefined
  return {
    inputUsd: price.promptPer1M / 1_000_000,
    outputUsd: price.completionPer1M / 1_000_000,
    ...(valid(price.cachedInputPer1M)
      ? { cachedInputUsd: price.cachedInputPer1M / 1_000_000 }
      : {}),
    ...(valid(price.cacheCreationPer1M)
      ? { cacheWriteUsd: price.cacheCreationPer1M / 1_000_000 }
      : {}),
  }
}

export async function applyAiSdkEngineMode(
  opts: SendOptions,
  mode: AiSdkEngineMode,
  turn: {
    providerId: string
    settings?: Pick<AppSettings, "aiSdkRuntime" | "providerSettings" | "customProviders"> | null
  }
): Promise<void> {
  const minimal = mode === "minimal"
  const prefs = turn.settings?.aiSdkRuntime
  opts.engineMode = mode
  opts.contextPruneEnabled = minimal
  const limit = prefs?.bashMaxTimeoutMs
  opts.bashMaxTimeoutMs =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.min(86_400_000, Math.max(1_000, Math.floor(limit)))
      : minimal
        ? 3_600_000
        : 600_000
  const enabled = prefs?.runtimeMeterEnabled ?? minimal
  opts.runtimeMeter = { enabled, factsOnly: minimal }
  if (enabled) {
    const { resolveModelPricingUsd } = await import("@/lib/usage/pricing")
    const pricing = runtimeTokenRates(
      resolveModelPricingUsd(turn.providerId, opts.model, { settings: turn.settings ?? undefined })
    )
    if (pricing) opts.runtimeMeter.pricingPerToken = pricing
    if (opts.compaction?.contextWindow)
      opts.runtimeMeter.contextWindow = opts.compaction.contextWindow
  }
  if (minimal) {
    opts.toolSearchMode = "on"
    opts.toolSearchEnabled = true
    delete opts.alwaysLoadServers
  }
}
