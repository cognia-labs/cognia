// Shared types for the external-format importers (ChatGPT / Claude / Gemini).

import type {
  ChatImportFormat,
  ChatImportWarning,
  ImportedConversation,
} from "@cognia/plugin-contract/lib/data/importers/types"
export type {
  BuiltInChatImportFormat,
  ChatImportConflictStrategy,
  ChatImportFormat,
  ChatImportOptions,
  ChatImportWarning,
  ChatImportWarningCode,
  ChatImporter,
  ImportedConversation,
  PluginChatImportFormat,
} from "@cognia/plugin-contract/lib/data/importers/types"

export interface ChatImportResult {
  format: ChatImportFormat
  conversations: ImportedConversation[]
  /** Aggregated conversion warnings across all parsed conversations / archive entries (F4 / F5). */
  warnings?: ChatImportWarning[]
}
