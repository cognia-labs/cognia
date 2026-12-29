import type { ManageMemoryCommand } from "./manage"

/**
 * The stored memories a command names. `null` for a clear, whose rows are the
 * ones its query matches when it runs. A new memory names no stored row.
 */
export function memoryCommandTargets(command: ManageMemoryCommand): string[] | null {
  switch (command.kind) {
    case "clear":
    case "clear-history":
      return null
    case "create":
    case "import":
      return []
    case "resolve-conflict":
      return [command.keepId, command.dropId]
    default:
      return [command.id]
  }
}
