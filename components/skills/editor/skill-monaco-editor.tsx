"use client"

import { useEffect, useRef, useState } from "react"
import dynamic from "next/dynamic"
import type { OnMount } from "@monaco-editor/react"
import { configureMonacoLoader } from "@/lib/canvas/monaco-loader"
import { useMonacoActiveTheme } from "@/hooks/git/use-monaco-active-theme"
import {
  mountMonacoWorkbench,
  type IMonacoEditor,
  type MonacoNamespace,
  type MonacoWorkbenchHandle,
} from "@/lib/editor-workbench/monaco-workbench"
import type { MonacoLanguage } from "./language-from-path"
import { LspServerHint } from "@/components/editor/lsp-server-hint"
import { MonacoDiagnosticsBar } from "@/components/editor/monaco-diagnostics-bar"
import type { MonacoLike, EditorLike } from "@/hooks/use-monaco-markers"

const Editor = dynamic(
  () => {
    configureMonacoLoader()
    return import("@monaco-editor/react")
  },
  { ssr: false }
)

interface Props {
  value: string
  language: MonacoLanguage
  onChange: (next: string) => void
  readOnly?: boolean
  /**
   * Owning skill id; combined with `documentId` to build the stable
   * `skill:///{skillId}/{documentId}.{ext}` URI the VS Code reuse layer
   * uses to address this editor.
   */
  skillId?: string
  /**
   * Stable per-file id (usually the row id of `skillFiles`). The caller
   * should pass `key={documentId}` on the host so React tears down + re-
   * mounts the editor when the active file switches; the workbench's URI
   * is derived from this prop.
   */
  documentId?: string
  /** Real bundle-relative path used by the shared multi-file LSP workspace. */
  path?: string
}

export function SkillMonacoEditor({
  value,
  language,
  onChange,
  readOnly,
  skillId,
  documentId,
  path,
}: Props) {
  const { themeId, registerMonaco } = useMonacoActiveTheme()
  const handleRef = useRef<MonacoWorkbenchHandle | null>(null)
  // Captured on mount so the diagnostics bar can read this editor's markers.
  const [diag, setDiag] = useState<{ monaco: MonacoLike; editor: EditorLike } | null>(null)

  // Tear down the workbench when the component unmounts OR when document
  // identity changes. Callers should re-key the editor by `documentId`
  // for a clean unmount/remount on file switches; this effect is the
  // defensive net in case they don't.
  useEffect(() => {
    return () => {
      handleRef.current?.dispose()
      handleRef.current = null
    }
  }, [skillId, documentId])

  const handleMount: OnMount = (editor, monaco) => {
    setDiag({
      monaco: monaco as unknown as MonacoLike,
      editor: editor as unknown as EditorLike,
    })
    registerMonaco(monaco)
    if (!skillId || !documentId) return
    handleRef.current = mountMonacoWorkbench(
      editor as unknown as IMonacoEditor,
      monaco as unknown as MonacoNamespace,
      {
        surface: "skill",
        skillId,
        documentId,
        pathSegments: path?.split("/").filter(Boolean),
        language,
        initialContent: value,
      }
    )
  }

  return (
    <div className="flex h-full flex-col">
      <LspServerHint language={language} />
      <div className="min-h-0 flex-1">
        <Editor
          value={value}
          language={language}
          theme={themeId}
          options={{
            readOnly,
            minimap: { enabled: false },
            fontSize: 13,
            scrollBeyondLastLine: false,
            wordWrap: "on",
            renderWhitespace: "selection",
          }}
          onChange={(v) => onChange(v ?? "")}
          onMount={handleMount}
          height="100%"
        />
      </div>
      <MonacoDiagnosticsBar monaco={diag?.monaco ?? null} editor={diag?.editor ?? null} />
    </div>
  )
}
