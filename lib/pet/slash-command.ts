// Action handler for the `/pet` slash command. The pet's manifest
// (`lib/pet/module.ts`) lists the command, so the composer's picker shows it
// without loading this file (ADR-0250 §14).
//
// Surface (ADR-0273):
//   /pet | /pet status — whether the pet is on, its figure shows, and do not disturb
//   /pet show          — raise the pet figure (a summon, which switches the pet on)
//   /pet dnd [30m|1h|2h|4h|off] — start do not disturb (default 1 hour) or end it
//
// Output is chat-facing markdown (English, like the sibling /goal and /status
// commands). Every answer is one the pet can stand behind: a host that cannot
// run the pet says so before anything is read or written.

import type { SlashContext } from "@cognia/plugin-contract/lib/slash-commands/builtin"
import type { PetAvailability, PetUnavailableReason } from "@/lib/pet/access/availability"
import type { PetState } from "@cognia/plugin-contract/types/pet/index"
import type { PetDndResult } from "@/lib/pet/set-dnd"
import {
  DEFAULT_PET_DND_MS,
  isPetDndActive,
  PET_DND_PRESETS,
  type PetDndPresetKey,
} from "@/lib/pet/dnd"

export type PetSubcommand = "status" | "show" | "dnd"

/** `/pet dnd` durations, in the words a person types: the presets' lengths. */
const DND_WORDS: Readonly<Record<PetDndPresetKey, string>> = {
  halfHour: "30m",
  hour: "1h",
  twoHours: "2h",
  fourHours: "4h",
}
const DND_DURATIONS: Readonly<Record<string, number>> = Object.fromEntries(
  PET_DND_PRESETS.map((preset) => [DND_WORDS[preset.key], preset.ms])
)

const USAGE = "Usage: `/pet <status | show | dnd [30m | 1h | 2h | 4h | off]>`"

export type PetCommand =
  { sub: "status" } | { sub: "show" } | { sub: "dnd"; durationMs: number | null }

export interface PetCommandResult {
  /** Markdown pushed into the chat as a system message. */
  system: string
}

/** What the pet is doing now, for `/pet status`. */
export interface PetCommandStatus {
  figureVisible: boolean
  state: PetState
}

/** Injection seams; every one defaults to the live pet. */
export interface PetCommandDeps {
  /** May the pet act in this webview right now, and if not, why. */
  availability?: () => PetAvailability | Promise<PetAvailability>
  status?: () => Promise<PetCommandStatus>
  /** Raise the figure; resolves whether it is on screen. */
  show?: () => Promise<boolean>
  /** Start (`durationMs`) or end (`null`) do not disturb. */
  setDnd?: (durationMs: number | null) => Promise<PetDndResult>
}

// Reached lazily: these pull the settings store and Dexie, which the
// parse-only paths of this module never need.
async function liveAvailability(): Promise<PetAvailability> {
  const [{ resolveLivePetAvailability }, { petSettingsView }, { DEFAULT_PET_SETTINGS }] =
    await Promise.all([
      import("@/lib/pet/access/availability"),
      import("@/lib/pet/settings"),
      import("@cognia/plugin-contract/types/pet/index"),
    ])
  const pet = petSettingsView.get()?.petSettings ?? DEFAULT_PET_SETTINGS
  return resolveLivePetAvailability(pet.enabled)
}

async function liveStatus(): Promise<PetCommandStatus> {
  const [{ getPetState }, { isPetWindowOpen }] = await Promise.all([
    import("@/lib/db/pet"),
    import("@/lib/tauri/pet-window"),
  ])
  const [state, figureVisible] = await Promise.all([getPetState(), isPetWindowOpen()])
  return { state, figureVisible }
}

async function liveShow(): Promise<boolean> {
  const { openDesktopPetWindow } = await import("@/lib/pet/commands")
  return openDesktopPetWindow()
}

async function liveSetDnd(durationMs: number | null): Promise<PetDndResult> {
  const { endPetDnd, startPetDnd } = await import("@/lib/pet/set-dnd")
  return durationMs === null ? endPetDnd() : startPetDnd(durationMs)
}

/** Structural refusals: nothing the user can toggle here would change them. */
function structuralRefusal(reason: Exclude<PetUnavailableReason, "disabled">): string {
  switch (reason) {
    case "unsupported-host":
      return "🖥️ The pet lives in the Cognia desktop app. Open the desktop app to use it."
    case "secondary-window":
      return "The pet can only be controlled from the main Cognia window."
  }
}

/** Parse the arg string; empty → status, unknown → error. */
export function parsePetArgs(args: string): PetCommand | { error: string } {
  const [head = "", value = ""] = (args ?? "").trim().toLowerCase().split(/\s+/)
  if (!head || head === "status") return { sub: "status" }
  if (head === "show") return { sub: "show" }
  if (head === "dnd") {
    if (!value) return { sub: "dnd", durationMs: DEFAULT_PET_DND_MS }
    if (value === "off") return { sub: "dnd", durationMs: null }
    const durationMs = DND_DURATIONS[value]
    if (durationMs !== undefined) return { sub: "dnd", durationMs }
    return { error: `Unknown do-not-disturb length \`${value}\`. ${USAGE}` }
  }
  return { error: `Unknown subcommand \`${head}\`. ${USAGE}` }
}

function formatUntil(until: number): string {
  return new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

function statusMessage(status: PetCommandStatus, switchedOff: boolean, now: number): string {
  const dnd = isPetDndActive(status.state.dndUntil, now)
    ? `on until ${formatUntil(status.state.dndUntil!)}`
    : "off"
  const lines = [
    "### Desktop pet",
    "",
    `- **Pet**: ${switchedOff ? "switched off" : "on"}`,
    `- **Figure**: ${status.figureVisible ? "on the desktop" : "hidden"}`,
    `- **Do not disturb**: ${dnd}`,
  ]
  if (switchedOff) {
    lines.push("", "_Turn it on in **Settings → Pet**, or bring it back with `/pet show`._")
  }
  return lines.join("\n")
}

/**
 * Dispatch a parsed `/pet` invocation. Do not disturb is the pet's own record,
 * so it can be set while the pet is switched off: switching the pet back on
 * then does not interrupt.
 */
export async function dispatchPetSubcommand(
  args: string,
  now: number = Date.now(),
  deps: PetCommandDeps = {}
): Promise<PetCommandResult> {
  const parsed = parsePetArgs(args)
  if ("error" in parsed) return { system: parsed.error }

  const availability = await (deps.availability ?? liveAvailability)()
  if (!availability.available && availability.reason !== "disabled") {
    return { system: structuralRefusal(availability.reason) }
  }
  const switchedOff = !availability.available

  switch (parsed.sub) {
    case "status":
      return { system: statusMessage(await (deps.status ?? liveStatus)(), switchedOff, now) }
    case "show": {
      const shown = await (deps.show ?? liveShow)()
      if (!shown) return { system: "The pet's window could not be opened." }
      return {
        system: switchedOff ? "🐾 Switched the pet on and brought it back." : "🐾 Here it is.",
      }
    }
    case "dnd": {
      const result = await (deps.setDnd ?? liveSetDnd)(parsed.durationMs)
      if (!result.ok) return { system: `That length is not allowed. ${USAGE}` }
      return {
        system:
          result.dndUntil === null
            ? "🔔 Do not disturb is off."
            : `🔕 Do not disturb until ${formatUntil(result.dndUntil)}.`,
      }
    }
  }
}

/**
 * The `/pet` handler. Desktop-app only, like the pet itself: it stays listed
 * on every host and answers honestly where the pet cannot run.
 */
export async function run(ctx: SlashContext): Promise<void> {
  const result = await dispatchPetSubcommand(ctx.args)
  ctx.pushSystemMessage(result.system)
}
