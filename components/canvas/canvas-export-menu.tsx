"use client"

/**
 * Canvas Export Menu — download / copy the active document. The available file
 * formats come from the same resolver that runs the export
 * (`getCanvasExportFormats` / `exportCanvasDocument`), so every entry can be
 * carried out: previewable documents add HTML / SVG / PNG, and plain code
 * exports its source or a text PDF of it. Serialization and saving live in
 * `lib/canvas/document-export.ts`, feedback in `useCanvasDocumentExport`.
 *
 * "Save as template…" (ADR-0223, while the template platform is on) keeps the
 * document's current text as a document template Files can start from.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  Copy,
  Download,
  FileCode2,
  FileDown,
  FileText,
  ImageIcon,
  LayoutTemplateIcon,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  SaveDocumentTemplateDialog,
  type SaveDocumentTemplateRequest,
} from "@/components/document-templates/save-document-template-dialog"
import { isUnifiedTemplatePlatformEnabled } from "@/lib/templates/feature-flags"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { flushPendingCanvasEdits } from "@/lib/canvas/pending-edits"
import { copyCanvasDocumentToClipboard, getCanvasExportFormats } from "@/lib/canvas/document-export"
import { useCanvasDocumentExport } from "@/hooks/canvas/use-canvas-document-export"
import type {
  ArtifactExportFormat,
  CanvasDocument,
} from "@cognia/plugin-contract/types/artifact/artifact"

interface CanvasExportMenuProps {
  documentId: string | null
  className?: string
}

const FORMAT_META: Record<
  ArtifactExportFormat,
  {
    labelKey: "formatRaw" | "formatHtml" | "formatSvg" | "formatPng" | "formatPdf"
    icon: typeof FileDown
  }
> = {
  raw: { labelKey: "formatRaw", icon: FileDown },
  html: { labelKey: "formatHtml", icon: FileCode2 },
  svg: { labelKey: "formatSvg", icon: FileCode2 },
  png: { labelKey: "formatPng", icon: ImageIcon },
  pdf: { labelKey: "formatPdf", icon: FileText },
}

export function CanvasExportMenu({ documentId, className }: CanvasExportMenuProps) {
  const t = useTranslations("canvas.exportMenu")
  const doc = useArtifactStore((s) => (documentId ? s.canvasDocuments[documentId] : undefined))

  const formats = doc ? getCanvasExportFormats(doc) : []
  const [saveRequest, setSaveRequest] = useState<SaveDocumentTemplateRequest | null>(null)
  const templatesEnabled = isUnifiedTemplatePlatformEnabled()

  // Says what happened: saved, a render or save failure with its cause, or
  // nothing for a dismissed save dialog.
  const exportDocument = useCanvasDocumentExport()

  const readLatestDoc = (fallback: CanvasDocument): CanvasDocument => {
    flushPendingCanvasEdits(fallback.id)
    return useArtifactStore.getState?.()?.canvasDocuments?.[fallback.id] ?? fallback
  }

  const handleCopy = async (target: CanvasDocument) => {
    const latest = readLatestDoc(target)
    const ok = await copyCanvasDocumentToClipboard(latest)
    if (ok) toast.success(t("copied"))
    else toast.error(t("copyFailed"))
  }

  return (
    <>
      <DropdownMenu>
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={className ?? "size-7"}
                disabled={!doc}
                aria-label={t("label")}
                data-testid="canvas-export-trigger"
              >
                <Download className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t("label")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="w-48">
          {doc && (
            <>
              {formats.map((format) => {
                const meta = FORMAT_META[format]
                const Icon = meta.icon
                return (
                  <DropdownMenuItem
                    key={format}
                    onClick={() => void exportDocument(readLatestDoc(doc), format)}
                  >
                    <Icon className="mr-2 size-3.5" />
                    {t(meta.labelKey)}
                  </DropdownMenuItem>
                )
              })}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => void handleCopy(doc)}>
                <Copy className="mr-2 size-3.5" />
                {t("copy")}
              </DropdownMenuItem>
              {templatesEnabled ? (
                <DropdownMenuItem
                  onClick={() => {
                    const latest = readLatestDoc(doc)
                    setSaveRequest({
                      mode: "create",
                      name: latest.title,
                      draft: {
                        content: latest.content,
                        language: latest.language,
                        type: latest.type,
                      },
                    })
                  }}
                  data-testid="canvas-save-template"
                >
                  <LayoutTemplateIcon className="mr-2 size-3.5" />
                  {t("saveAsTemplate")}
                </DropdownMenuItem>
              ) : null}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <SaveDocumentTemplateDialog request={saveRequest} onClose={() => setSaveRequest(null)} />
    </>
  )
}
