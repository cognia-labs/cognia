/**
 * The agent's half of the desktop pet (ADR-0273): `pet_show` puts the pet
 * figure on screen or opens Settings → Pet, and `pet_deliver` leaves a message
 * in the pet conversation. The nurture tools (status, care, say, reward) went
 * with the nurture game.
 *
 * ## Why this rides the plugin-tool relay
 *
 * The built-in-skill tier is the wrong shape: its surfacing switch turns Lark,
 * IM, issues, scheduler and the pet on together, and its write tier puts an
 * approval dialog with an A2UI card in front of every mutation. The relay
 * expresses the pet's real constraints instead: a module's tool family decides
 * per host what a run is offered (the desktop app only), and the window it
 * opens lives in the renderer, which the sidecar cannot reach.
 *
 * ## A module tool contribution
 *
 * The pet module's manifest declares the tool's consent and effect
 * (ADR-0250 §14 amendment), and {@link toolFamily} decides what a run is
 * offered and runs a call.
 *
 * ## Import discipline
 *
 * Static imports here are TYPE-ONLY or pure. The generated tools registry
 * loads this file on every host, the Node CLI (no DOM) included, so every
 * real dependency is reached through `await import()` at call time.
 */

import type {
  ModuleToolEntry,
  ModuleToolFamily,
  ToolSurfaceContext,
} from "@/lib/modules/manifest-types"
import type { PetAvailability, PetUnavailableReason } from "./access/availability"
import type { PetDeliveryResult } from "./delivery/deliver"
import { isPetSettingsPane, PET_SETTINGS_PANES, type PetSettingsPane } from "./settings-panes"

export const PET_SHOW_TOOL_NAME = "pet_show"

export const PET_DELIVER_TOOL_NAME = "pet_deliver"

export const PET_TOOL_NAMES = [PET_SHOW_TOOL_NAME, PET_DELIVER_TOOL_NAME] as const

const SHOW_TARGETS = ["figure", "settings"] as const
type ShowTarget = (typeof SHOW_TARGETS)[number]

export function buildPetManifestEntries(): ModuleToolEntry[] {
  return [
    {
      name: PET_SHOW_TOOL_NAME,
      description:
        'Bring the desktop pet to the user\'s attention: raise its figure on the desktop (target "figure"), or open Settings → Pet, optionally on a pane (target "settings"). Raising the figure also switches the pet on when the user has it turned off. Ask the user before using this unprompted, since the figure floats above whatever they are doing.',
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          target: { type: "string", enum: [...SHOW_TARGETS] },
          pane: { type: "string", enum: [...PET_SETTINGS_PANES] },
        },
      },
    },
    {
      name: PET_DELIVER_TOOL_NAME,
      description:
        "Leave a message for the user in their desktop pet's conversation, where they find it when they next look. It is shown word for word under this conversation's name, starts no turn, and raises no notification. Use it for a result or a heads-up worth finding later, not for progress. At most three a day from one conversation; `delivered: false` says why a message was not left, and it is not kept for later; `queued: true` says it follows once the pet has finished its turn.",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: {
            type: "string",
            description: "The message, as plain text, at most 4000 characters.",
          },
          title: { type: "string" },
          link: { type: "string", description: "An http or https address the message links to." },
        },
      },
    },
  ]
}

export type PetToolFailureCode =
  "invalid_arguments" | "pet_disabled" | "pet_unavailable_here" | "figure_unavailable"

interface Failure {
  ok: false
  code: PetToolFailureCode
  error: string
}

function fail(code: PetToolFailureCode, error: string): Failure {
  return { ok: false, code, error }
}

export interface PetToolContext {
  sessionId?: string
}

export interface PetToolDeps {
  /** Open the figure's window (a summon, which switches the pet on). */
  openFigure: () => Promise<boolean>
  /** Ask the shell to open Settings → Pet; false where there is no shell. */
  openSettings: (pane?: PetSettingsPane) => boolean
  /**
   * Whether the pet may act on this host right now, and if not, why. A pet
   * that is merely switched off can be summoned (which switches it on); a web
   * or mobile host cannot host it.
   */
  availability: () => PetAvailability
  /** Leave a message in the pet conversation from the conversation `sessionId`. */
  deliver: (
    sessionId: string,
    message: { text: string; title?: string; link?: string }
  ) => Promise<PetDeliveryResult>
}

let testDepsFactory: (() => PetToolDeps) | null = null

/**
 * Test seam, mirroring `__setVectorToolDepsForTesting`. The routing suite needs
 * to prove the relay reaches this family ahead of the plugin registry without
 * standing up Dexie, a settings store and a window.
 */
export function __setPetToolDepsForTesting(factory: (() => PetToolDeps) | null): void {
  testDepsFactory = factory
}

/**
 * Resolve the real dependencies. Everything is reached through `await import()`
 * so this module stays importable from the Node CLI, which has no DOM.
 */
export async function resolvePetToolDeps(): Promise<PetToolDeps> {
  if (testDepsFactory) return testDepsFactory()
  const [commands, panes, settings, availability] = await Promise.all([
    import("./commands"),
    import("./settings-panes"),
    import("./settings"),
    import("./access/availability"),
  ])
  return {
    openFigure: () => commands.openDesktopPetWindow(),
    openSettings: (pane) => panes.requestPetSettings(pane ? { pane } : {}),
    availability: () =>
      availability.resolveLivePetAvailability(
        settings.petSettingsView.get()?.petSettings?.enabled !== false
      ),
    async deliver(sessionId, message) {
      const [{ deliver }, { getSession }] = await Promise.all([
        import("./delivery/live"),
        import("@/lib/db/sessions"),
      ])
      const session = await getSession(sessionId)
      return deliver({
        source: { kind: "agent", id: sessionId, name: session?.title?.trim() || sessionId },
        ...message,
      })
    },
  }
}

function unavailable(reason: PetUnavailableReason): Failure {
  return reason === "disabled"
    ? fail(
        "pet_disabled",
        'The desktop pet is switched off in Settings. Raising it with target "figure" switches it back on.'
      )
    : fail(
        "pet_unavailable_here",
        "The pet only runs in the main window of the Cognia desktop app, not on this surface."
      )
}

function str(args: Record<string, unknown>, key: string): string | null {
  const v = args[key]
  return typeof v === "string" && v.trim() ? v.trim() : null
}

/**
 * Run one pet tool. Never throws: every failure collapses onto the `ok: false`
 * envelope, because the relay hands an `ok: false` payload to the model as a
 * successful tool result, and a refusal is something the model should adapt to
 * rather than an aborted step.
 */
export async function runPetBuiltinTool(
  name: string,
  args: Record<string, unknown>,
  deps: PetToolDeps,
  context: PetToolContext = {}
): Promise<unknown> {
  try {
    if (name === PET_DELIVER_TOOL_NAME) {
      const text = str(args, "text")
      if (text === null) return fail("invalid_arguments", "text is required")
      if (!context.sessionId) {
        return fail("invalid_arguments", "This run has no conversation to deliver from.")
      }
      const title = str(args, "title")
      const link = str(args, "link")
      const result = await deps.deliver(context.sessionId, {
        text,
        ...(title ? { title } : {}),
        ...(link ? { link } : {}),
      })
      return { ok: true, ...result }
    }
    if (name !== PET_SHOW_TOOL_NAME) {
      return fail("invalid_arguments", `Unknown pet tool "${name}"`)
    }
    const targetRaw = str(args, "target") ?? "figure"
    if (!SHOW_TARGETS.includes(targetRaw as ShowTarget)) {
      return fail("invalid_arguments", `target must be one of ${SHOW_TARGETS.join(", ")}`)
    }
    const target = targetRaw as ShowTarget
    const paneRaw = str(args, "pane")
    if (paneRaw !== null && !isPetSettingsPane(paneRaw)) {
      return fail("invalid_arguments", `pane must be one of ${PET_SETTINGS_PANES.join(", ")}`)
    }
    const pane = paneRaw ?? undefined
    const availability = deps.availability()
    if (!availability.available) {
      // Raising the figure is a summon, and a summon switches the pet on
      // (ADR-0273): exactly what the user's own hotkey and tray toggle do,
      // and the `ask` consent tier sits in front of this call. Settings has
      // no such meaning, and a web or mobile host or a secondary window
      // cannot host the pet at all.
      const summons = target === "figure" && availability.reason === "disabled"
      if (!summons) return unavailable(availability.reason)
    }
    if (target === "figure") {
      const opened = await deps.openFigure()
      if (!opened) return fail("figure_unavailable", "The desktop pet window could not be opened.")
      return {
        ok: true,
        target,
        opened: true,
        ...(availability.available ? {} : { switchedOn: true }),
      }
    }
    if (!deps.openSettings(pane)) {
      return fail("pet_unavailable_here", "There is no window here to open Settings in.")
    }
    return { ok: true, target, opened: true, ...(pane ? { pane } : {}) }
  } catch (err) {
    return fail("invalid_arguments", err instanceof Error ? err.message : String(err))
  }
}

/**
 * The pet module's tool family (ADR-0250 §14 amendment). Offered only when
 * the user turned the pet tools on (`selfInvokeTools.pet`) and only in the
 * desktop app, where the pet runs (ADR-0273): anywhere else every call could
 * only refuse. The runner re-checks availability at call time, because a
 * setting can change between the manifest being built and a tool being run.
 */
export const toolFamily: ModuleToolFamily = {
  surface(ctx: ToolSurfaceContext) {
    if (ctx.settings?.selfInvokeTools?.pet !== true || ctx.host !== "desktop") return null
    return { tools: buildPetManifestEntries() }
  },
  async run(name, args, call) {
    return runPetBuiltinTool(name, args, await resolvePetToolDeps(), { sessionId: call.sessionId })
  },
}
