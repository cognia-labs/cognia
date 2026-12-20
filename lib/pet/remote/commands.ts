// The companion wire names for the remote pet page (ADR-0219 as amended by
// ADR-0273 §12).
//
// One list, read by both halves: the host's dispatch family
// (`host-dispatch.ts`, delegated from `lib/companion/desktop-write-source.ts`)
// and the paired device's typed client (`client.ts`). The contract itself
// lives in `protocol/companion-commands.json`; `commands.test.ts` holds this
// list equal to the `pet` resource descriptors there, so a command added on
// one side only fails a test instead of answering `unknown desktop-write
// command`.

export const PET_REMOTE_COMMANDS = {
  get: "pet_get",
  dndSet: "pet_dnd_set",
} as const

export type PetRemoteCommand = (typeof PET_REMOTE_COMMANDS)[keyof typeof PET_REMOTE_COMMANDS]

export const PET_REMOTE_COMMAND_NAMES: readonly PetRemoteCommand[] =
  Object.values(PET_REMOTE_COMMANDS)

const NAME_SET: ReadonlySet<string> = new Set(PET_REMOTE_COMMAND_NAMES)

export function isPetRemoteCommand(command: string): command is PetRemoteCommand {
  return NAME_SET.has(command)
}

/**
 * The commands that change the host pet. Never part of
 * `MOBILE_OUTBOUND_COMMANDS`: a do-not-disturb request replayed from an
 * offline queue would start a quiet stretch at the wrong moment, so a paired
 * device calls these live or not at all.
 */
export const PET_REMOTE_WRITE_COMMANDS: readonly PetRemoteCommand[] = [PET_REMOTE_COMMANDS.dndSet]
