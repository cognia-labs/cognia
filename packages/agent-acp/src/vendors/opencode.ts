import type {
  AcpPermissionMode,
  ExternalAgentToolMetadata,
} from "@cognia/agent-contracts/external-agent"
import type { AcpVendorProfile } from "../vendor-profile"

/**
 * OpenCode's ACP surface exposes its agent selector through the session `mode`
 * config option (default visible primary agents `"build"` and `"plan"`, plus
 * any custom primary agents). Tool approval flows through
 * `session/request_permission`, so every non-plan canonical mode maps to
 * `"build"` and the local permission broker keeps the requested policy.
 */
const OPENCODE_PERMISSION_MODES: Record<AcpPermissionMode, string> = {
  default: "build",
  acceptEdits: "build",
  bypassPermissions: "build",
  plan: "plan",
  dontAsk: "build",
}

function opencodeToolMetadata(
  meta: Record<string, unknown> | null | undefined,
  sessionId: string
): ExternalAgentToolMetadata | undefined {
  const child = meta?.["opencode/child-session"]
  if (!child || typeof child !== "object" || Array.isArray(child)) return undefined
  const record = child as Record<string, unknown>
  const childId = typeof record.id === "string" ? record.id.trim() : ""
  if (!childId || childId === sessionId) return undefined
  const parentSessionId =
    typeof record.parentID === "string" && record.parentID.trim()
      ? record.parentID.trim()
      : sessionId
  return {
    nativeSubagent: {
      runtime: "opencode",
      parentSessionId,
      sessionId: childId,
      readOnly: true,
    },
  }
}

/** OpenCode over ACP (the `opencode-acp` preset). */
export const openCodeAcpProfile: AcpVendorProfile = Object.freeze<AcpVendorProfile>({
  id: "opencode-acp",
  label: "OpenCode",
  commandNames: ["opencode"],
  sseMcpServersUnsupported:
    "OpenCode ACP does not support legacy SSE MCP servers; use streamable HTTP or stdio",
  usageUpdateScope: "session_context",
  terminalAuth: { methodId: "opencode-login", args: ["auth", "login"] },
  toolMetadata: opencodeToolMetadata,
  permissionModes: {
    toNative: (mode) => OPENCODE_PERMISSION_MODES[mode] ?? mode,
    toCanonical: (nativeMode, current) => {
      if (nativeMode === "plan") return "plan"
      // "build" (and custom executable primary agents) carry every executable
      // canonical mode. Keep the session's current executable mode so a server
      // echo does not collapse acceptEdits / bypassPermissions / dontAsk into "default".
      if (current && current !== "plan" && OPENCODE_PERMISSION_MODES[current] === "build") {
        return current
      }
      return "default"
    },
  },
})
