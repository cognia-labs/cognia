/**
 * Plugin Export API Implementation
 *
 * Provides export capabilities to plugins.
 */

import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import {
  exportToRichMarkdown,
  exportToRichJSON,
  exportToHTML,
  exportToPlainText,
  exportToAnimatedHTML,
  generateFilename as generateExportFilename,
} from "@/lib/export"
import { loadExportLabels } from "@/lib/export/labels"
import { saveExport } from "@/lib/files/save-export"
import { createPluginSystemLogger, loggers } from "../core/logger"
import { createApiGuardedAPI } from "./api-permission-gate"
import type {
  PluginExportAPI,
  ExportFormat,
  ExportOptions,
  ExportData,
  ExportResult,
  CustomExporter,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type { Session, UIMessage } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { resolveSessionTwinProvenance } from "@/lib/twin/export-provenance"
import { enforceExportDisclosure } from "@/lib/export/disclosure"
import type { SingleExportFormat } from "@/lib/export/single"

/**
 * Normalise a plugin-facing `Session` into the persistence-shaped
 * `ChatSession` the rich-markdown / HTML writers expect. Plugin code
 * may pass `Date` instances for createdAt/updatedAt; the writers want
 * ms-since-epoch numbers, so we coerce here.
 */
function toChatSession(session: Session): ChatSession {
  const toMs = (v: number | Date) => (v instanceof Date ? v.getTime() : v)
  return {
    ...session,
    createdAt: toMs(session.createdAt),
    updatedAt: toMs(session.updatedAt),
  } as ChatSession
}

/**
 * Normalise a plugin-facing `UIMessage[]` into `StoredMessage[]`. Plugin
 * code may omit `sessionId` / `parts` (the bridge supplies them later);
 * for the writers we synthesise a single text part from `content` and
 * fall back to the session id supplied by the caller.
 */
function toStoredMessages(messages: UIMessage[], sessionId: string): StoredMessage[] {
  return messages.map((m) => {
    const createdAt =
      typeof m.createdAt === "number"
        ? m.createdAt
        : m.createdAt instanceof Date
          ? m.createdAt.getTime()
          : Date.now()
    const parts =
      m.parts && m.parts.length > 0
        ? m.parts
        : ([{ type: "text", text: m.content ?? "" }] as unknown as StoredMessage["parts"])
    return {
      id: m.id,
      sessionId: m.sessionId ?? sessionId,
      role: m.role,
      parts,
      senderId: m.senderId,
      senderKind: m.senderKind,
      metadata: m.metadata,
      createdAt,
    }
  })
}

// Registry for custom exporters
const customExporters = new Map<string, CustomExporter>()

/**
 * Create the Export API for a plugin
 */
export function createExportAPI(pluginId: string): PluginExportAPI {
  const logger = createPluginSystemLogger(pluginId)
  const api: PluginExportAPI = {
    exportSession: async (sessionId: string, options: ExportOptions): Promise<ExportResult> => {
      const { getPluginEventHooks } = await import("../messaging/hooks-system")
      const { useSessionStore } = await import("@/stores/chat/session-store")
      const { messageRepository } = await import("./message-repository")
      const hooks = getPluginEventHooks()
      // Plugin host: announce session export start. The pipeline always emits
      // a matching complete (success/failure) below.
      await hooks.dispatchExportStart(sessionId, options.format)
      try {
        const sessionStore = useSessionStore.getState()
        const session = sessionStore.sessions.find((s) => s.id === sessionId)

        if (!session) {
          hooks.dispatchExportComplete(sessionId, options.format, false)
          return { success: false, error: "Session not found" }
        }

        const messages = await (async () => {
          const { historyReferencesLiveOnHost } =
            await import("@/lib/chat/mentions/host-references")
          const { getSessionHistoryMode } = await import("@/lib/sync/session-history")
          if (historyReferencesLiveOnHost() && getSessionHistoryMode(sessionId) !== "local") {
            const { resolveAuthoritativeSessionMessages } =
              await import("@/lib/export/resolve-session-messages")
            const asChatSession: ChatSession = {
              ...(session as unknown as ChatSession),
              createdAt:
                session.createdAt instanceof Date
                  ? session.createdAt.getTime()
                  : Number(session.createdAt ?? 0),
              updatedAt:
                session.updatedAt instanceof Date
                  ? session.updatedAt.getTime()
                  : Number(session.updatedAt ?? 0),
            }
            const resolved = await resolveAuthoritativeSessionMessages(asChatSession)
            return resolved.messages as unknown as Awaited<
              ReturnType<typeof messageRepository.getBySessionId>
            >
          }
          return messageRepository.getBySessionId(sessionId)
        })()
        const exportedAt = new Date()

        const exportData: ExportData = {
          session,
          messages,
          exportedAt,
        }

        const result = await performExport(exportData, options, pluginId)
        hooks.dispatchExportComplete(sessionId, options.format, result.success)
        return result
      } catch (error) {
        hooks.dispatchExportComplete(sessionId, options.format, false)
        logger.error("Export session failed:", error)
        return {
          success: false,
          error: error instanceof Error ? error.message : "Export failed",
        }
      }
    },

    exportProject: async (projectId: string, options: ExportOptions): Promise<ExportResult> => {
      const { getPluginEventHooks } = await import("../messaging/hooks-system")
      const { useProjectStore } = await import("@/stores/project/project-store")
      const hooks = getPluginEventHooks()
      // Plugin host: announce project export start, mirror complete on every
      // exit branch (not-found / success / thrown).
      await hooks.dispatchProjectExportStart(projectId, options.format)
      try {
        const projectStore = useProjectStore.getState()
        const project = projectStore.projects.find((p) => p.id === projectId)

        if (!project) {
          hooks.dispatchProjectExportComplete(projectId, options.format, false)
          return { success: false, error: "Project not found" }
        }

        const exportedAt = new Date()
        const exportData: ExportData = {
          project,
          exportedAt,
        }

        const result = await performExport(exportData, options, pluginId)
        hooks.dispatchProjectExportComplete(projectId, options.format, result.success)
        return result
      } catch (error) {
        hooks.dispatchProjectExportComplete(projectId, options.format, false)
        logger.error("Export project failed:", error)
        return {
          success: false,
          error: error instanceof Error ? error.message : "Export failed",
        }
      }
    },

    exportMessages: async (messages, options: ExportOptions): Promise<ExportResult> => {
      try {
        const exportedAt = new Date()
        const exportData: ExportData = {
          messages,
          exportedAt,
        }

        return await performExport(exportData, options, pluginId)
      } catch (error) {
        logger.error("Export messages failed:", error)
        return {
          success: false,
          error: error instanceof Error ? error.message : "Export failed",
        }
      }
    },

    download: (result: ExportResult, filename?: string) => {
      if (result.success && result.blob) {
        const finalFilename = filename || result.filename || "export"
        void saveExport({
          filename: finalFilename,
          mimeType: result.blob.type || "application/octet-stream",
          data: result.blob,
        })
        logger.info(`Downloaded: ${finalFilename}`)
      }
    },

    registerExporter: (exporter: CustomExporter) => {
      const exporterId = `${pluginId}:${exporter.id}`
      const registered = { ...exporter, id: exporterId }
      customExporters.set(exporterId, registered)
      logger.info(`Registered exporter: ${exporter.name}`)

      return () => {
        if (customExporters.get(exporterId) !== registered) return
        customExporters.delete(exporterId)
        logger.info(`Unregistered exporter: ${exporter.name}`)
      }
    },

    getAvailableFormats: (): ExportFormat[] => {
      return ["markdown", "json", "html", "animated-html", "pdf", "text"]
    },

    getCustomExporters: (): CustomExporter[] => {
      return Array.from(customExporters.entries())
        .filter(([id]) => id.startsWith(`${pluginId}:`))
        .map(([, exporter]) => exporter)
    },

    generateFilename: (title: string, extension: string): string => {
      return generateExportFilename(title, extension)
    },
  }

  // `download` writes plugin-supplied bytes to the user's disk on the back of
  // an export flow — gate it with the session-export permission too.
  return createApiGuardedAPI(
    pluginId,
    api,
    {
      exportSession: "export:session",
      exportMessages: "export:session",
      exportProject: "export:project",
      download: "export:session",
    },
    {
      // Pure helpers / contribution registration — no user data access.
      unguarded: [
        "registerExporter",
        "getAvailableFormats",
        "getCustomExporters",
        "generateFilename",
      ],
      // Writes a file to the user's downloads.
      callKinds: { download: "effect" },
    }
  )
}

/**
 * Perform the actual export
 */
async function performExport(
  data: ExportData,
  options: ExportOptions,
  pluginId: string
): Promise<ExportResult> {
  data = projectRemoteDocumentData(data, true)
  const { format, ...restOptions } = options

  let content: string
  let mimeType: string
  let extension: string

  // Resolve message-backed provenance before any exporter or plugin transform.
  // This keeps historical Twin attribution stable after character rebinding.
  const exportedAtMs = data.exportedAt instanceof Date ? data.exportedAt.getTime() : Date.now()
  let writerSession: ChatSession | null = data.session ? toChatSession(data.session) : null
  let writerMessages: StoredMessage[] | null =
    data.session && data.messages ? toStoredMessages(data.messages, data.session.id) : null

  // Support `exportMessages` (messages without a session) and `exportProject`
  // (project without a session/messages) across every built-in format instead
  // of rejecting them with "Session and messages required".
  if (!writerSession && data.messages) {
    writerSession = {
      id: "messages-export",
      title: data.project?.name || "Messages Export",
      createdAt: exportedAtMs,
      updatedAt: exportedAtMs,
    } as ChatSession
    writerMessages = toStoredMessages(data.messages, writerSession.id)
  } else if (!writerSession && data.project) {
    const project = data.project
    const projectCreatedMs =
      project.createdAt instanceof Date
        ? project.createdAt.getTime()
        : typeof project.createdAt === "number"
          ? project.createdAt
          : exportedAtMs
    const projectUpdatedMs =
      project.updatedAt instanceof Date
        ? project.updatedAt.getTime()
        : typeof project.updatedAt === "number"
          ? project.updatedAt
          : exportedAtMs
    writerSession = {
      id: `project-${project.id}`,
      title: project.name || "Project Export",
      createdAt: projectCreatedMs,
      updatedAt: projectUpdatedMs,
    } as ChatSession
    const summaryLines = [
      `# ${project.name}`,
      ...(project.description ? ["", project.description] : []),
      ...(project.customInstructions ? ["", "## Instructions", project.customInstructions] : []),
      ...(project.knowledgeBase?.length
        ? [
            "",
            "## Knowledge Base",
            ...project.knowledgeBase.map((item) => `- ${item.name} (${item.type})`),
          ]
        : []),
    ]
    writerMessages = [
      {
        id: `project-summary-${project.id}`,
        sessionId: writerSession.id,
        role: "assistant",
        parts: [
          { type: "text", text: summaryLines.join("\n") },
        ] as unknown as StoredMessage["parts"],
        createdAt: projectUpdatedMs,
      },
    ]
  }

  const provenance =
    data.session && writerSession
      ? await resolveSessionTwinProvenance(writerSession, writerMessages ?? [])
      : undefined

  // Check for custom exporter first
  const requestedExporterId = String(format).includes(":")
    ? String(format)
    : `${pluginId}:${String(format)}`
  const customExporter = requestedExporterId.startsWith(`${pluginId}:`)
    ? customExporters.get(requestedExporterId)
    : undefined

  if (customExporter) {
    try {
      const result = await customExporter.export(data)
      const disclosureFormat: SingleExportFormat = customExporter.mimeType.includes("html")
        ? "html"
        : customExporter.mimeType.includes("json")
          ? "json"
          : "text"
      let payload: string | Blob = result
      if (provenance?.length) {
        const textual =
          typeof result === "string" ||
          customExporter.mimeType.startsWith("text/") ||
          customExporter.mimeType.includes("json") ||
          customExporter.mimeType.includes("html")
        if (!textual) {
          return {
            success: false,
            error: "Custom binary exporters cannot safely disclose Digital Twin provenance",
          }
        }
        const text = typeof result === "string" ? result : await result.text()
        payload = enforceExportDisclosure(text, disclosureFormat, provenance)
      }
      const blob =
        payload instanceof Blob ? payload : new Blob([payload], { type: customExporter.mimeType })

      return {
        success: true,
        blob,
        filename: generateExportFilename(
          data.session?.title || data.project?.name || "export",
          customExporter.extension
        ),
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Custom export failed",
      }
    }
  }

  const { visibleThread } = await import("@/lib/chat/branch-visibility")
  const activeWriterMessages =
    writerSession && writerMessages
      ? visibleThread(writerMessages, writerSession.activeBranchByGroup ?? {})
      : writerMessages

  switch (format) {
    case "markdown":
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for markdown export" }
      }
      content = exportToRichMarkdown({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        labels: await loadExportLabels(),
        includeMetadata: restOptions.includeMetadata,
        includeTimestamps: restOptions.showTimestamps,
        includeTokens: restOptions.showTokens,
      })
      mimeType = "text/markdown"
      extension = "md"
      break

    case "json":
      if (data.project && !data.session && !data.messages) {
        content = JSON.stringify(
          {
            project: data.project,
            exportedAt: data.exportedAt,
          },
          null,
          2
        )
        mimeType = "application/json"
        extension = "json"
        break
      }
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for JSON export" }
      }
      content = exportToRichJSON({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        includeMetadata: restOptions.includeMetadata,
        includeTimestamps: restOptions.showTimestamps,
        includeTokens: restOptions.showTokens,
      })
      mimeType = "application/json"
      extension = "json"
      break

    case "html":
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for HTML export" }
      }
      content = exportToHTML({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        labels: await loadExportLabels(),
        includeMetadata: restOptions.includeMetadata,
        includeTimestamps: restOptions.showTimestamps,
        includeTokens: restOptions.showTokens,
      })
      mimeType = "text/html"
      extension = "html"
      break

    case "animated-html":
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for animated HTML export" }
      }
      content = exportToAnimatedHTML({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        labels: await loadExportLabels(),
        includeMetadata: restOptions.includeMetadata,
        includeTimestamps: restOptions.showTimestamps,
        includeTokens: restOptions.showTokens,
      })
      mimeType = "text/html"
      extension = "html"
      break

    case "text":
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for text export" }
      }
      content = exportToPlainText({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        labels: await loadExportLabels(),
        includeTimestamps: restOptions.showTimestamps,
      })
      mimeType = "text/plain"
      extension = "txt"
      break

    case "pdf": {
      if (!writerSession || !activeWriterMessages) {
        return { success: false, error: "Session and messages required for PDF export" }
      }
      const markdown = exportToRichMarkdown({
        session: writerSession,
        messages: activeWriterMessages,
        exportedAt: data.exportedAt,
        labels: await loadExportLabels(),
        includeMetadata: restOptions.includeMetadata,
        includeTimestamps: restOptions.showTimestamps,
        includeTokens: restOptions.showTokens,
      })
      const { getPluginEventHooks } = await import("../messaging/hooks-system")
      const transformed = await getPluginEventHooks().dispatchExportTransform(markdown, "pdf")
      const disclosed = enforceExportDisclosure(transformed, "markdown", provenance)
      const [{ parseMarkdownBlocks }, { generatePdf }] = await Promise.all([
        import("@/lib/files/document-writer/blocks"),
        import("@/lib/files/document-writer"),
      ])
      const title = data.session?.title || data.project?.name || "Export"
      const written = await generatePdf({ title, blocks: parseMarkdownBlocks(disclosed) })
      const pdfBlob =
        written.data.type === "application/pdf"
          ? written.data
          : new Blob([written.data], { type: "application/pdf" })
      const pdfFilename = generateExportFilename(title, "pdf")
      loggers.manager.info(`Exported as pdf: ${pdfFilename}`)
      return {
        success: true,
        blob: pdfBlob,
        filename: pdfFilename,
      }
    }

    default:
      return { success: false, error: `Unsupported format: ${format}` }
  }

  // Plugin host: let plugins rewrite the rendered payload before it lands
  // in the result blob. The pipeline returns the original content unchanged
  // when no plugin transforms it.
  const { getPluginEventHooks } = await import("../messaging/hooks-system")
  const transformed = await getPluginEventHooks().dispatchExportTransform(content, format)
  const disclosureFormat: SingleExportFormat =
    format === "animated-html" ? "animated" : (format as SingleExportFormat)
  const disclosed = enforceExportDisclosure(transformed, disclosureFormat, provenance)
  const blob = new Blob([disclosed], { type: mimeType })
  const filename = generateExportFilename(
    data.session?.title || data.project?.name || "export",
    extension
  )

  loggers.manager.info(`Exported as ${format}: ${filename}`)

  return {
    success: true,
    blob,
    filename,
  }
}

/**
 * Clear all custom exporters (for testing purposes)
 */
export function clearCustomExporters(): void {
  customExporters.clear()
}
