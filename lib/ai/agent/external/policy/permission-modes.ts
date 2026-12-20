import type {
  AcpPermissionMode,
  ExternalAgentConfig,
  ExternalAgentProtocol,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { resolveAcpVendorProfile, type AcpVendorProfile } from "@cognia/agent-acp/vendor-profile"
import { ACP_VENDOR_PROFILES } from "@cognia/agent-acp/vendor-profiles"
import { isCapabilityUsable } from "@cognia/agent-config-types/external-agent-capability"
import {
  clampPermissionModeTo,
  PERMISSION_MODE_RANK,
} from "@cognia/agent-contracts/permission-lattice"
import { externalCapabilityManifest } from "../capability/capability-manifest"

/**
 * Per-backend permission-mode capability map.
 *
 * `AcpPermissionMode` is the canonical (ACP / Claude Code) permission model with
 * five rungs. Not every external-agent backend can honour all five — e.g. the
 * Codex app-server has no native `bypassPermissions` switch (it is emulated via
 * `approvalPolicy: never`) and no pre-approval registry for `dontAsk`. This
 * module is the single source of truth for:
 *  - which modes a given protocol can actually enforce, and
 *  - how to {@link adaptPermissionMode | adapt} a requested mode the backend
 *    cannot honour down to the nearest one it can — never escalating beyond the
 *    user's intent.
 *
 * Both the runtime (manager → session creation / `setSessionMode`) and the UI
 * (settings + scheduler payload editors) consume it so the mode a user picks,
 * the mode persisted on disk, and the mode the backend runs under stay in sync.
 */

/**
 * All canonical modes in UX display order (most-common first), independent of
 * the authority order (`PERMISSION_MODE_RANK`) used for clamping. ACP (Claude Code) is
 * the reference backend and supports every entry here.
 */
export const ALL_PERMISSION_MODES: readonly AcpPermissionMode[] = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
] as const

/**
 * Modes each built-in protocol can enforce, in display order. Plugin-contributed
 * (`${pluginId}:${id}`) protocols are not listed; {@link supportedPermissionModes}
 * falls back to the full ACP set for them and lets the adapter clamp at runtime.
 *
 * - `acp` — reference model, all five.
 * - `pi-rpc` — all five. The bundled Cognia extension intercepts every native
 *   Pi tool call via `pi.on("tool_call")`, and `plan` / `dontAsk` additionally
 *   pin Pi's own `--tools` allowlist at spawn time, so the restrictive modes
 *   have a process-level floor rather than resting on interception alone.
 * - `codex-app-server` / `opencode` / `opencode-v2` — no pre-approval registry, so `dontAsk`
 *   ("deny unless pre-approved") has no distinct behaviour and is dropped; the
 *   other four map onto their native approval policies.
 * - `a2a` / `http` / `websocket` — fire-and-forget request/response transports
 *   with no client-side tool-approval loop, so only the pass-through `default`
 *   is meaningful; the remote agent owns its own policy.
 * - `dsh-sdk` — everything EXCEPT `default`. That exception is derived, not
 *   listed: see {@link supportedPermissionModes}.
 */
export const PROTOCOL_PERMISSION_MODE_SUPPORT: Record<
  ExternalAgentProtocol,
  readonly AcpPermissionMode[]
> = {
  acp: ALL_PERMISSION_MODES,
  // The launch-time modes only. `default` means "ask me per tool call", and
  // this transport cannot carry the question — `respondToPermission` on the DSH
  // SDK client throws, and the preset's own description says authority is
  // granted at launch. Listing all five here meant a user could pick `default`,
  // see it persisted, and get workspace-write behaviour with no prompt.
  // Enforced by {@link supportedPermissionModes} against the capability
  // manifest, so this row cannot drift back.
  "dsh-sdk": ["acceptEdits", "bypassPermissions", "plan", "dontAsk"],
  "pi-rpc": ALL_PERMISSION_MODES,
  // The CLI cannot ask the host or enforce an allowlist. Unsupported modes
  // clamp to plan, never to automatic confirmations.
  "aider-cli": ["bypassPermissions", "plan"],
  "openclaude-cli": ALL_PERMISSION_MODES,
  "crush-http": ["default"],
  "continue-cli": ["bypassPermissions", "plan"],
  "rovo-http": ["default"],
  "codebuff-sdk": ["default"],
  "codex-app-server": ["default", "acceptEdits", "bypassPermissions", "plan"],
  "codex-siwc-app-server": ["default", "acceptEdits", "bypassPermissions", "plan"],
  opencode: ["default", "acceptEdits", "bypassPermissions", "plan"],
  "opencode-v2": ["default", "acceptEdits", "bypassPermissions", "plan"],
  a2a: ["default"],
  http: ["default"],
  websocket: ["default"],
  custom: ALL_PERMISSION_MODES,
}

/** Optional vendor identity used to narrow ACP protocol capabilities. */
export interface PermissionModeContext {
  presetId?: string
  command?: string
}

/** Whether a protocol/vendor honors Cognia's per-tool approval rule lists. */
export interface ApprovalRuleSupport {
  requireApprovalFor: boolean
  autoApprovePatterns: boolean
  reason?: string
}

function resolveAcpVendor(
  protocol: ExternalAgentProtocol,
  context?: PermissionModeContext
): AcpVendorProfile | undefined {
  if (protocol !== "acp" || !context) return undefined
  const preset = context.presetId && context.presetId !== "custom" ? context.presetId : undefined
  const command = context.command?.trim() || undefined
  if (!preset && !command) return undefined
  return resolveAcpVendorProfile(
    {
      ...(preset ? { metadata: { preset } } : {}),
      ...(command ? { process: { command, args: [] } } : {}),
    },
    ACP_VENDOR_PROFILES
  )
}

/**
 * The permission modes a backend can enforce, in display order. Unknown /
 * plugin-contributed protocols fall back to the full canonical set. When an
 * ACP vendor context (`presetId` / `command`) is supplied, modes the vendor
 * explicitly rejects at startup/session prep are filtered out.
 */
export function supportedPermissionModes(
  protocol: ExternalAgentProtocol,
  context?: PermissionModeContext
): readonly AcpPermissionMode[] {
  const declared = PROTOCOL_PERMISSION_MODE_SUPPORT[protocol] ?? ALL_PERMISSION_MODES
  // `default` means "ask me per tool call" for any backend that has a local
  // authority model — and a protocol the capability manifest says cannot carry
  // a mid-turn question cannot honour that. Deriving the exception here rather
  // than trusting each row to remember is what stops a new protocol repeating
  // the DSH mistake: the row gets written before anyone checks the transport,
  // and the manifest is where that check already lives.
  //
  // The `length > 1` qualifier is what keeps a2a / http / websocket intact. For
  // them `default` is not a promise to ask, it is the pass-through: the remote
  // agent owns its own policy and there is no other mode to offer. Stripping it
  // would leave the picker empty and clamp to nothing.
  let modes =
    declared.length > 1 && declared.includes("default") && !protocolCanAskMidTurn(protocol)
      ? declared.filter((mode) => mode !== "default")
      : declared

  const vendor = resolveAcpVendor(protocol, context)
  if (vendor?.permissionModes) {
    const vendorModes = vendor.permissionModes
    if (vendorModes.supportedCanonicalModes) {
      const allowed = new Set(vendorModes.supportedCanonicalModes)
      modes = modes.filter((mode) => allowed.has(mode))
    }
    modes = modes.filter((mode) => {
      try {
        vendorModes.toNative(mode)
        return true
      } catch {
        return false
      }
    })
  }
  return modes.length > 0 ? modes : ["default"]
}

/**
 * Whether `protocol` (and resolved ACP vendor, if any) can enforce Cognia's
 * per-tool `requireApprovalFor` and `autoApprovePatterns` rules at runtime.
 */
export function approvalRuleSupport(
  protocol: ExternalAgentProtocol,
  context?: PermissionModeContext
): ApprovalRuleSupport {
  if (protocol === "crush-http") {
    return {
      requireApprovalFor: false,
      autoApprovePatterns: true,
      reason: "Crush cannot force an approval for native tools that do not request permission",
    }
  }
  if (protocol === "continue-cli") {
    return {
      requireApprovalFor: false,
      autoApprovePatterns: false,
      reason: "Continue headless mode cannot enforce per-tool approval rules",
    }
  }
  if (protocol === "codebuff-sdk") {
    return {
      requireApprovalFor: false,
      autoApprovePatterns: false,
      reason:
        "Codebuff SDK cannot enforce arbitrary native tool-rule matching; use operation approvals",
    }
  }
  const vendor = resolveAcpVendor(protocol, context)
  if (vendor) {
    if (vendor.id === "minimax-code") {
      return {
        requireApprovalFor: false,
        autoApprovePatterns: true,
        reason:
          "MiniMax ACP cannot enforce requireApprovalFor: native tools can bypass ACP approval",
      }
    }
    if (vendor.validateConfiguration) {
      try {
        vendor.validateConfiguration({
          id: "probe",
          name: vendor.label,
          enabled: true,
          protocol: "acp",
          transport: "stdio",
          stateIsolation: "isolated",
          requireApprovalFor: ["*"],
        } as ExternalAgentConfig)
      } catch (error) {
        return {
          requireApprovalFor: false,
          autoApprovePatterns: true,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }
  }
  return { requireApprovalFor: true, autoApprovePatterns: true }
}

/**
 * Can this protocol interrupt a turn to ask for approval?
 *
 * Reads the shipped capability manifest (ADR-0090 external SSOT). A protocol
 * with no manifest row — a plugin's — is given the benefit of the doubt: its
 * adapter clamps at runtime, and refusing `default` for every contributed
 * protocol would break the ones that do implement approval.
 */
function protocolCanAskMidTurn(protocol: ExternalAgentProtocol): boolean {
  const row =
    externalCapabilityManifest().protocols[
      protocol as keyof ReturnType<typeof externalCapabilityManifest>["protocols"]
    ]
  if (!row) return true
  return isCapabilityUsable(row.capabilities["permissions.interrupt-resume"].level)
}

/**
 * Whether `mode` is natively enforceable by `protocol` (and optional vendor).
 */
export function isPermissionModeSupported(
  mode: AcpPermissionMode,
  protocol: ExternalAgentProtocol,
  context?: PermissionModeContext
): boolean {
  return supportedPermissionModes(protocol, context).includes(mode)
}

/**
 * The outcome of clamping a requested permission mode to what a backend can
 * enforce.
 */
export interface AdaptedPermissionMode {
  /** The effective mode the backend will actually run under. */
  mode: AcpPermissionMode
  /** The mode originally requested. */
  requested: AcpPermissionMode
  /** True when `mode` differs from `requested`. */
  adapted: boolean
}

/**
 * Map a requested mode onto the nearest mode `protocol` (and optional vendor)
 * can enforce.
 *
 * When the request is already supported it passes through unchanged. Otherwise
 * we clamp to the nearest supported mode whose authority (`PERMISSION_MODE_RANK`)
 * is **at or below** the request (rounding toward restriction so we never grant
 * more than asked). If every supported mode is strictly more permissive than the
 * request — e.g. a backend that only offers `default` was asked for read-only
 * `plan` — we fall back to the least-permissive supported mode, the closest the
 * backend can get, and flag `adapted` so callers can surface the gap.
 */
export function adaptPermissionMode(
  requested: AcpPermissionMode,
  protocol: ExternalAgentProtocol,
  context?: PermissionModeContext
): AdaptedPermissionMode {
  const supported = supportedPermissionModes(protocol, context)
  if (supported.includes(requested)) {
    return { mode: requested, requested, adapted: false }
  }

  const chosen =
    clampPermissionModeTo(requested, supported) ??
    [...supported].sort((a, b) => PERMISSION_MODE_RANK[a] - PERMISSION_MODE_RANK[b])[0]

  return { mode: chosen, requested, adapted: true }
}
