import type { AppSettings, Character, ChatSession } from "@cognia/agent-config-types"
import type { SessionImAuthority } from "@cognia/plugin-contract/types/connectors/binding"
import { resolveSandboxEnabled, resolveSandboxSessionBinding } from "@/lib/sandbox/binding"

/** Shared picker and tool-discovery policy. The local Host still authorizes each operation. */
export function canUseBackgroundWindowChat(
  session: Readonly<ChatSession & SessionImAuthority> | null | undefined,
  agent: Readonly<Character> | null | undefined,
  settings?: Pick<AppSettings, "sandboxTier" | "sandboxDefaultEnabled"> | null
) {
  if (
    !session?.id ||
    !agent?.enableComputerUse ||
    (session.kind && session.kind !== "direct") ||
    session.platformBinding ||
    session.imAuthorityBinding ||
    session.managedAcceptance ||
    session.surfaceBinding?.kind === "session"
  )
    return false
  const inputs = { session, character: agent, appSettings: settings ?? undefined }
  return (
    !resolveSandboxEnabled(inputs) &&
    resolveSandboxSessionBinding(inputs).computerTarget === "local"
  )
}
