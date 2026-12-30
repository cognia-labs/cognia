/**
 * The startup warning for a chat whose sandbox is on where it cannot work.
 *
 * On Windows the default configuration refuses every tool that starts a
 * program (see `runtime/sandbox/platform-guidance.ts`). Learning that one
 * refused tool at a time reads like a broken install, so the TUI and the
 * readline REPL say it before the first turn, and the TUI again whenever the
 * sandbox is switched back on.
 */
import type { ResolvedConfig } from "../../config/schema"
import {
  sandboxUnsupportedHere,
  TURN_SANDBOX_OFF_COMMAND,
} from "../../runtime/sandbox/platform-guidance"
import { createCliTranslator } from "../i18n"
import { isBuiltinBackend } from "./backend-capabilities"

/** The localized warning, or `undefined` when the sandbox works or is not used. */
export function sandboxPlatformNotice(
  config: Pick<ResolvedConfig, "agentBackend" | "locale" | "sandbox">,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== "win32" || !isBuiltinBackend(config.agentBackend)) return undefined
  if (!sandboxUnsupportedHere(config, platform)) return undefined
  return createCliTranslator(config.locale, "cliUiStartup")("sandboxOnWindows", {
    command: TURN_SANDBOX_OFF_COMMAND,
  })
}
