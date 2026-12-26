/**
 * Where this Host runs its own plugins' tools for a turn a paired device sent.
 *
 * The device resolved the turn's options, and with them a placement for the
 * tools it runs itself. That one lives in the device's process and says nothing
 * here. A tool of a plugin installed on this Host runs here, so the Host places
 * it by its own rules, as `resolveSendOptions` does for a chat typed at it: in
 * a container where an always-on Host says so (`./host-task-placement.ts`), else
 * by what the conversation, the character and the app settings chose.
 *
 * Computer Use is never enabled: a device reaches this Host's screen through
 * grants of its own (ADR-0234), not through a plugin's tool.
 */

import type { ChatSession, SendOptions } from "@cognia/agent-config-types"
import type { SandboxSessionBinding } from "@cognia/plugin-contract/types/sandbox/index"

import { resolveSandboxEnabled, resolveSandboxSessionBinding } from "@/lib/sandbox/binding"
import { clampSandboxPolicy } from "@/lib/sandbox/policy-bridge"
import { sandboxSessionRuntime, type BindSandboxSessionInput } from "@/lib/sandbox/session-runtime"
import { loggers } from "@cognia/logging"

export type PairedTurnSession = Pick<
  ChatSession,
  "id" | "projectId" | "executionContext" | "characterId" | "sandboxEnabled" | "sandboxTier"
>

/**
 * Bind the placement, and answer whether it is proven to keep its commands off
 * the network. Never throws: a placement this Host cannot give makes the tools
 * that need it refuse, not the turn.
 */
export async function placePairedTurnTools(
  session: PairedTurnSession,
  options: Pick<SendOptions, "cwd" | "personalEgressFenced">,
  { container, executionRunId }: { container: boolean; executionRunId?: string }
): Promise<boolean> {
  const [{ getSettings }, { resolveCharacterById }] = await Promise.all([
    import("@/lib/db/settings"),
    import("@/lib/db/characters"),
  ])
  const [settings, character] = await Promise.all([
    getSettings().catch(() => undefined),
    session.characterId
      ? resolveCharacterById(session.characterId).catch(() => undefined)
      : undefined,
  ])
  const run = executionRunId ? { executionRunId } : {}
  if (
    !container &&
    !resolveSandboxEnabled({
      session: { sandboxEnabled: session.sandboxEnabled },
      character: { sandboxEnabled: character?.sandboxEnabled },
      appSettings: { sandboxDefaultEnabled: settings?.sandboxDefaultEnabled },
    })
  ) {
    await sandboxSessionRuntime
      .bindUnsandboxedSession({ sessionId: session.id, ...run })
      .catch((error: unknown) => reportUnplaced(session.id, "os", error))
    return false
  }

  const ladder = resolveSandboxSessionBinding({
    session: { sandboxTier: session.sandboxTier },
    character: { sandboxTier: character?.sandboxTier },
    appSettings: { sandboxTier: settings?.sandboxTier },
  })
  const binding: SandboxSessionBinding = container
    ? { shellTier: "container", computerTarget: "local" }
    : ladder
  const policy =
    clampSandboxPolicy(
      options.personalEgressFenced === false ? undefined : { network: "off" },
      character?.sandboxPolicy ?? settings?.sandboxPolicy
    ) ?? null
  const input: BindSandboxSessionInput = {
    sessionId: session.id,
    ...run,
    characterId: character?.id,
    binding,
    policy,
    confine: {
      writable: policy?.writableRoots ?? [],
      readable: policy?.readableRoots ?? [],
      network: policy?.network ?? "off",
      networkHosts: policy?.networkAllowlist ?? [],
    },
    sandboxEnabled: true,
    computerUseEnabled: false,
    workspaceRoot: options.cwd,
  }
  try {
    return sandboxSessionRuntime.enforcesNetworkOff(await sandboxSessionRuntime.bindSession(input))
  } catch (error) {
    reportUnplaced(session.id, binding.shellTier, error)
    sandboxSessionRuntime.bindUnplacedSession(input, error)
    return false
  }
}

function reportUnplaced(sessionId: string, shellTier: string, error: unknown): void {
  loggers.app.warn("paired turn: the Host could not place its plugin tools", {
    sessionId,
    shellTier,
    error: String(error),
  })
}
