/**
 * What preset — and what legacy mode record — this turn runs under (ADR-0117).
 *
 * `build-options.ts` used to read `useAgentRuntimeStore.getState().modeId`, a
 * single app-wide value. ADR-0117 made the selection per-session, so the send
 * path and the two pickers had drifted apart: choosing a mode in the settings
 * sheet or the composer chip changed the recorded composition and nothing else.
 * The prompt and the tool whitelist still came from the global id.
 *
 * Two values come back rather than one, because they answer different questions:
 *
 *   - `preset` owns the prompt delta and the default tool set. Minimal, Code and
 *     Creator have no `AgentModeConfig` at all, so a mode-record-only resolution
 *     cannot see them.
 *   - `mode` is the legacy record, when one backs the preset. It still owns the
 *     model / temperature / max-token overrides that `buildAgentModeSessionUpdate`
 *     reads, which the preset shape does not carry.
 *
 * Extracted from the send path rather than inlined because `build-options.ts` is
 * ~3,700 lines and async; this decision is worth asserting on directly.
 */

import { meetPermissionMode } from "@cognia/agent-contracts/permission-lattice"
import { resolveActiveAgentMode } from "@/lib/agent/resolve-agent-mode"
import { permissionPreference } from "./resolve-composition"
import { appPresetCatalog } from "@/lib/agent/composition/app-preset-catalog"
import { compositionForSession } from "@/stores/agent/agent-runtime-store"
import { STANDARD_PRESET, presetFromAgentMode } from "@/lib/agent/composition/preset-catalog"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import type {
  AgentPermissionMode,
  AppSettings,
  Character,
  ChatSession,
} from "@cognia/agent-config-types"
import { resolveSandboxEnabled } from "@/lib/sandbox/binding"
import type {
  AgentCompositionSelectionV1,
  AgentPresetDefinitionV1,
} from "@cognia/agent-config-types/agent-composition"
import type { MessageRunMetadata } from "@/lib/chat/message-run-metadata"

export interface TurnAgentMode {
  /** Absent only when the caller suppressed modes entirely. */
  preset?: AgentPresetDefinitionV1
  /** Absent for a preset with no legacy mode behind it (Minimal / Code / Creator). */
  mode?: AgentModeConfig
  /**
   * Permission this composition asks for, when it asks for one at all.
   *
   * Deliberately NOT the fully resolved authority: every built-in preset carries
   * a `recommends.authority`, so passing that through unconditionally would
   * shadow the character's and the app's permission mode for every session —
   * a silent behaviour change for users who never touched a mode. Only an
   * explicit axis choice on the selection, or a preset that has no mode record
   * to speak for it, contributes here. `maxAuthority` still caps the result.
   */
  requestedAuthority?: AgentPermissionMode
}

export interface ResolveTurnAgentModeInput {
  /** `null` suppresses modes; a record overrides the session's selection. */
  explicitMode?: AgentModeConfig | null
  /** Direct chat cannot open the authoring root owned by /creator. */
  chat?: boolean
  sessionId?: string
  /**
   * Selection owned by the caller rather than the desktop store: the connector
   * runtime's own config stack, a bot's projected composition. Without it a
   * turn composes from `compositionForSession`, which falls back to the desktop
   * user's default for any session the store has never seen.
   */
  selection?: AgentCompositionSelectionV1
}

/** The permission/sandbox ladder shared by local extension execution surfaces. */
export function resolveTurnAuthority(
  input: ResolveTurnAgentModeInput & {
    session?: Pick<ChatSession, "id" | "permissionMode" | "sandboxEnabled"> | null
    character?: Pick<Character, "permissionMode" | "sandboxEnabled"> | null
    appSettings?: Pick<AppSettings, "permissionMode" | "sandboxDefaultEnabled"> | null
  }
): { permissionMode?: AgentPermissionMode; sandboxEnabled: boolean } {
  const mode = resolveTurnAgentMode({ ...input, sessionId: input.session?.id ?? input.sessionId })
  return {
    permissionMode: turnPermission(
      mode,
      input.session?.permissionMode,
      input.character?.permissionMode,
      input.appSettings?.permissionMode
    ),
    sandboxEnabled: resolveSandboxEnabled({
      session: { sandboxEnabled: input.session?.sandboxEnabled },
      character: { sandboxEnabled: input.character?.sandboxEnabled },
      appSettings: { sandboxDefaultEnabled: input.appSettings?.sandboxDefaultEnabled },
    }),
  }
}

/** Apply the preset ceiling after choosing a preference, including existing sessions. */
export function turnPermission(
  mode: TurnAgentMode,
  session?: AgentPermissionMode,
  character?: AgentPermissionMode,
  fallback?: AgentPermissionMode
): AgentPermissionMode | undefined {
  const requested =
    permissionPreference(session, mode.requestedAuthority, mode.mode?.permissionMode) ??
    character ??
    fallback
  return capAuthority(requested, mode.preset?.maxAuthority)
}

/** A preset's `maxAuthority` caps the request on the one permission lattice. */
function capAuthority(
  requested: AgentPermissionMode | undefined,
  max: AgentPermissionMode | undefined
): AgentPermissionMode | undefined {
  if (!requested) return undefined
  return meetPermissionMode(requested, max)
}

export function resolveTurnAgentMode(input: ResolveTurnAgentModeInput = {}): TurnAgentMode {
  // Suppression: the caller wants no mode contribution at all. Everything
  // downstream short-circuits on the absent fields, exactly as before.
  if (input.explicitMode === null) return {}

  // Explicit override — the scheduler passes a resolved record for a payload's
  // `agentModeId`, which must win over whatever the synthetic session selected.
  if (input.explicitMode) {
    const preset = presetFromAgentMode(
      input.explicitMode,
      input.explicitMode.type === "custom" || input.explicitMode.type === "plugin"
        ? input.explicitMode.type
        : "builtin"
    )
    return {
      preset,
      mode: input.explicitMode,
      requestedAuthority: input.explicitMode.permissionMode,
    }
  }

  const selection = input.selection ?? compositionForSession(input.sessionId)
  const preset =
    appPresetCatalog().find(
      (candidate) =>
        candidate.id === selection.presetId &&
        (!input.chat || candidate.visibility !== "developer-only")
    ) ?? STANDARD_PRESET

  // A preset that projects a mode keeps that mode's permission at its existing
  // precedence (via `mode.permissionMode` in the send path), so only a preset
  // with nothing behind it speaks for itself here.
  const mode = resolveActiveAgentMode(preset.legacyModeId ?? preset.id)
  const presetOnlyAuthority = mode ? undefined : preset.recommends?.authority

  return {
    preset,
    mode,
    requestedAuthority: capAuthority(
      selection.authority ?? presetOnlyAuthority,
      preset.maxAuthority
    ),
  }
}

/**
 * The identity the transcript stamps on a completed turn, so the message
 * header keeps naming the composition that produced it (`Build`, `Plan`…)
 * after the session selection later moves on. `undefined` when the caller
 * suppressed modes (`explicitMode: null`) — no stamp beats a wrong stamp.
 */
export function turnAgentStamp(
  execution?: import("@cognia/agent-config-types/agent-execution").AgentExecutionSendSpec
): MessageRunMetadata["agent"] {
  const mode = execution?.composition
  if (!mode) return execution?.compositionUnavailable ? { unavailable: true } : undefined
  return {
    presetId: mode.presetId,
    name: mode.presetName,
    icon: mode.presetIcon,
    toolPresentation: mode.toolPresentation,
    warnings: mode.warnings,
  }
}
