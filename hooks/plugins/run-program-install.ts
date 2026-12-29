/**
 * Run the install command of a missing program where the user sees it.
 *
 * The command only ever comes from `findProgramInstall`: the Host composes it
 * from the name of a package, and the review shows it in full before this runs.
 */

import { resolveHome } from "@/lib/memory/external/home"
import { awaitCommandEnd } from "@/lib/terminal/await-command-end"
import { currentTerminalHostKey } from "@/lib/terminal/host-capabilities"
import { selectTerminalTransport } from "@/lib/terminal/pick-transport"
import { runInTerminalDock } from "@/lib/terminal/run-in-dock"
import { getLiveSession } from "@/lib/terminal/session-registry"

/** The programs are looked for on this computer, so they are installed here too. */
export function canRunProgramInstall(): boolean {
  return selectTerminalTransport() === "tauri-channel"
}

export interface StartedInstall {
  sessionId: string
  /**
   * Whether the end of the command was seen. False when the shell does not
   * report it, or did not within `limitMs`.
   */
  ended: Promise<boolean>
}

/**
 * Start `command` in a terminal tab of its own. The tab does not start in the
 * open project, whose settings files (an `.npmrc`, say) could point the package
 * manager at another source.
 */
export async function runProgramInstall(
  name: string,
  command: string,
  limitMs: number
): Promise<StartedInstall> {
  if (!canRunProgramInstall()) throw new Error("no terminal on this computer")
  const home = await resolveHome()
  if (!home) throw new Error("the home folder is unknown")
  const sessionId = await runInTerminalDock(command, home, "", {
    title: name,
    hostKey: currentTerminalHostKey(),
    reveal: false,
  })
  const session = getLiveSession(sessionId)
  return {
    sessionId,
    ended: session
      ? awaitCommandEnd(session, { timeoutMs: limitMs }).then(
          ({ kind }) => kind === "ended" || kind === "exited"
        )
      : Promise.resolve(false),
  }
}
