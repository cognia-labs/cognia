// The session state the core file tools share. `createCoreTools` builds one
// context per session and hands it to every tool factory.

import type { LspResolver } from "../../../services/lsp/resolver.ts"
import type { ProcessSandboxScope } from "../../../platform/process/exec.ts"
import type { HostRpcCaller, SessionBgShellRegistry } from "../../state/host-background-shells.ts"
import type { BackgroundDelivery } from "../../state/background-shells.ts"
import type { ReadTracker } from "../../state/read-tracker.ts"
import type { BashSpillStore } from "../../state/bash-spill.ts"
import type { VerificationBudget } from "../../../shared/verification-budget.ts"

/** The slice of an LSP resolver the post-write diagnostics read. */
export type DiagnosticsSource = Pick<LspResolver, "getDiagnostics">

export interface CoreFileToolContext {
  verificationBudget?: VerificationBudget | undefined
  /** Same command-level Bash gate; never a new permission authority. */
  authorizeVerificationCommand?:
    ((input: unknown, signal?: AbortSignal) => Promise<unknown>) | undefined
  /**
   * Synchronous last check right before each batch command spawns, after every
   * await (ADR-0244 WP2b worker admission); a throw refuses the command.
   */
  beforeVerificationCommand?: (() => void) | undefined
  /** The session working directory; relative tool paths resolve against it. */
  cwd?: string | undefined
  /** Records reads so write/edit can enforce read-before-write. */
  readTracker?: ReadTracker | undefined
  lspResolver?: DiagnosticsSource | null | undefined
  /** The active model and provider; `read` inlines images only when they accept them. */
  model?: string | undefined
  provider?: string | undefined
  /** The session's background-shell registry (async `bash`, `bash_output`, `kill_shell`). */
  bgShells?: SessionBgShellRegistry | undefined
  /** Confines spawned commands when the host sandboxes built-in processes. */
  builtinProcessSandbox?: ProcessSandboxScope | undefined
  /** The host round-trip `Monitor` registers its durable watches through. */
  hostRpc?: HostRpcCaller | null | undefined
  processSignal?: AbortSignal | undefined
  groupProofSupported?: boolean | undefined
  /** The tool session's executor id: the owner of its jobs and monitors. */
  sessionId?: string | undefined
  /** The conversation its agent-started jobs and monitors report into (ADR-0249). */
  delivery?: BackgroundDelivery | undefined
  /** Session-scoped spill log store shared by `bash`, `verification_batch`, and `read`. */
  bashSpillStore?: BashSpillStore | undefined
  /**
   * Layered session runtime environment (`ProjectEnv < Character < Session`)
   * forwarded from `SendOptions.env` into AI SDK bash / shell tools (F13/F14).
   */
  sessionEnv?: Readonly<Record<string, string>> | undefined
}
