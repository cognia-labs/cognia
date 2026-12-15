/** The persisted vocabulary spans all lanes. Only the destination lane can resolve it. */
const OFFICIAL_MODES = Object.freeze(["enhanced", "pure"] as const)
const AI_SDK_MODES = Object.freeze(["enhanced", "minimal"] as const)
export type OfficialEngineMode = (typeof OFFICIAL_MODES)[number]
export type AiSdkEngineMode = (typeof AI_SDK_MODES)[number]
export type EngineMode = OfficialEngineMode | AiSdkEngineMode
export type EngineModeLane = "claude-agent-sdk" | "codex-app-server" | "ai-sdk"
export const ENGINE_MODES: readonly EngineMode[] = Object.freeze(["enhanced", "pure", "minimal"])
export const DEFAULT_ENGINE_MODE = "enhanced" as const

export function isEngineMode(value: unknown): value is EngineMode {
  return ENGINE_MODES.some((mode) => mode === value)
}

export function supportedEngineModes(lane: "ai-sdk"): readonly AiSdkEngineMode[]
export function supportedEngineModes(
  lane: Exclude<EngineModeLane, "ai-sdk">
): readonly OfficialEngineMode[]
export function supportedEngineModes(lane: EngineModeLane): readonly EngineMode[]
export function supportedEngineModes(lane: EngineModeLane): readonly EngineMode[] {
  return lane === "ai-sdk" ? AI_SDK_MODES : OFFICIAL_MODES
}

export function resolveEngineModeForLane(
  lane: "ai-sdk",
  threadMode: unknown,
  engineDefault: unknown
): AiSdkEngineMode
export function resolveEngineModeForLane(
  lane: Exclude<EngineModeLane, "ai-sdk">,
  threadMode: unknown,
  engineDefault: unknown
): OfficialEngineMode
export function resolveEngineModeForLane(
  lane: EngineModeLane,
  threadMode: unknown,
  engineDefault: unknown
): EngineMode
export function resolveEngineModeForLane(
  lane: EngineModeLane,
  threadMode: unknown,
  engineDefault: unknown
): EngineMode {
  const allowed = supportedEngineModes(lane)
  return (
    allowed.find((mode) => mode === threadMode) ??
    allowed.find((mode) => mode === engineDefault) ??
    DEFAULT_ENGINE_MODE
  )
}

export interface AiSdkRuntimePreferences {
  engineMode?: AiSdkEngineMode
  /** Stop using minimal even on threads with a saved override. */
  minimalDisabled?: boolean
  /** Defaults to true for minimal and false for standard. */
  runtimeMeterEnabled?: boolean
  /** Foreground ceiling in milliseconds, bounded by the execution backend and run budget. */
  bashMaxTimeoutMs?: number
}

interface RuntimeTokenRates {
  inputUsd: number
  cachedInputUsd?: number
  cacheWriteUsd?: number
  outputUsd: number
}

export interface RuntimeMeterPricingPerToken extends RuntimeTokenRates {
  longContextAbove?: number
  long?: RuntimeTokenRates
}

export interface RuntimeMeterOptions {
  enabled: boolean
  pricingPerToken?: RuntimeMeterPricingPerToken
  contextWindow?: number
  factsOnly?: boolean
}
