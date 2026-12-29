/**
 * Run the install command of a missing program where the user sees it.
 *
 * The command only ever comes from `findProgramInstall`: the Host composes it
 * from the name of a package, and the review shows it in full before this runs.
 */

import { resolveHome } from "@/lib/memory/external/home"
import { currentTerminalHostKey } from "@/lib/terminal/host-capabilities"
import { selectTerminalTransport } from "@/lib/terminal/pick-transport"
import { runInTerminalDock } from "@/lib/terminal/run-in-dock"

/** The programs are looked for on this computer, so they are installed here too. */
export function canRunProgramInstall(): boolean {
  return selectTerminalTransport() === "tauri-channel"
}

/**
 * Start `command` in a terminal tab of its own and answer its session id. The
 * tab does not start in the open project, whose settings files (an `.npmrc`,
 * say) could point the package manager at another source.
 */
export async function runProgramInstall(name: string, command: string): Promise<string> {
  if (!canRunProgramInstall()) throw new Error("no terminal on this computer")
  const home = await resolveHome()
  if (!home) throw new Error("the home folder is unknown")
  return runInTerminalDock(command, home, "", {
    title: name,
    hostKey: currentTerminalHostKey(),
    reveal: false,
  })
}
