/**
 * What to say when the sandbox is on where Cognia cannot confine a program.
 *
 * The CLI turns its OS sandbox on by default and never falls back to running a
 * tool outside it. Windows has no implementation for the tools that start
 * their own programs, and `sandbox_*` tools work there only through WSL2, so
 * the default install refuses both. Neither a retry nor a reinstall helps:
 * the refusal has to name the setting the user can change.
 */
import { externalAgentSandboxSupportsPlatform } from "@/lib/ai/agent/external/policy/security-policy"
import type { ResolvedConfig } from "../../config/schema"

/** Saves the choice for every later start; `/sandbox off` covers one session. */
export const TURN_SANDBOX_OFF_COMMAND = "cognia-agent config set sandbox.enabled false"

const TURN_SANDBOX_OFF =
  "The user can work without a sandbox: `/sandbox off` in the terminal UI for this session, " +
  `or \`${TURN_SANDBOX_OFF_COMMAND}\` for every later start. ` +
  "Programs then run with all of the user's own permissions."

const platformName = (platform: NodeJS.Platform) => (platform === "win32" ? "Windows" : platform)

/** Why a tool cannot start its program here, or `undefined` where it can. */
export function processSandboxPlatformReason(
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (externalAgentSandboxSupportsPlatform(platform)) return undefined
  return (
    "This tool did not run: the OS sandbox is on, and it cannot confine the programs this tool " +
    `starts on ${platformName(platform)}. Calling it again gives the same answer. ${TURN_SANDBOX_OFF}`
  )
}

/** What a refused `sandbox_*` call adds on a platform where setup can fix it. */
export function sandboxedToolGuidance(
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== "win32") return undefined
  return (
    "On Windows, the command line version runs sandboxed commands and file edits only through " +
    `WSL2 with bubblewrap and python3-seccomp, not through Docker. ${TURN_SANDBOX_OFF}`
  )
}

/** One line for a headless run in which a tool was refused for this reason. */
export const HEADLESS_SANDBOX_NOTICE =
  "some tools did not run because the sandbox is on and cannot confine them on this system. " +
  `To work without a sandbox, run: ${TURN_SANDBOX_OFF_COMMAND}`

/** Is this failed tool result one of the refusals above? */
export function isSandboxPlatformRefusal(result: unknown): boolean {
  const text = typeof result === "string" ? result : (JSON.stringify(result) ?? "")
  return text.includes(TURN_SANDBOX_OFF_COMMAND)
}

/** Does this configuration ask for a sandbox the platform cannot give the built-in agent? */
export function sandboxUnsupportedHere(
  config: Pick<ResolvedConfig, "sandbox">,
  platform: NodeJS.Platform = process.platform
): boolean {
  return (
    config.sandbox?.enabled === true &&
    config.sandbox.tier !== "microvm" &&
    !externalAgentSandboxSupportsPlatform(platform)
  )
}
