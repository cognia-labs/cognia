/**
 * The parent's half of a scripted Artifact frame, shared by every host that
 * runs one: the chat and dock preview (`components/artifacts/artifact-preview.tsx`)
 * and an installed Artifact App's window (ADR-0261 §5).
 *
 * A scripted frame is `sandbox="allow-scripts"` with an opaque origin. Its
 * document is the shell (`getReactShellHtml` / `getInteractiveHtmlShellHtml`);
 * once the shell reports `artifact-shell-ready`, the host sends its config,
 * the frame's storage, then the code. These two functions are the only place
 * the document and the code message are built, so both hosts run an artifact
 * byte-for-byte the same way.
 */
import { compileInteractiveHtml, type InteractiveHtmlProgram } from "../interactive-html"
import {
  getInteractiveHtmlShellHtml,
  getReactShellHtml,
  type ArtifactFrameRuntime,
} from "../preview-utils"
import type { ArtifactShellInboundMessage, ArtifactShellScript } from "./artifact-shell-entry"

/** The two executable Artifact shapes. */
export type ScriptedFrameMode = "react" | "interactive"

/**
 * How long a fresh shell may take to report ready. A frame that never does is
 * the shape a CSP refusal takes: the bundles are served and nothing runs.
 */
export const SHELL_READY_TIMEOUT_MS = 8000

export interface ScriptedFrameDocument {
  /** The `srcdoc` to load. */
  srcdoc: string
  /** For interactive HTML, the page's scripts, sent after the shell is ready. */
  scripts: ArtifactShellScript[]
}

/**
 * Build the document a scripted frame loads for `content`. A host that already
 * compiled the interactive program (to report dropped external scripts) passes
 * it as `program` instead of compiling twice.
 */
export function buildScriptedFrameDocument(
  mode: ScriptedFrameMode,
  content: string,
  runtime: ArtifactFrameRuntime,
  program: InteractiveHtmlProgram = mode === "interactive"
    ? compileInteractiveHtml(content)
    : { html: "", scripts: [], droppedExternalScripts: [] }
): ScriptedFrameDocument {
  if (mode === "react") return { srcdoc: getReactShellHtml(runtime), scripts: [] }
  return {
    srcdoc: getInteractiveHtmlShellHtml(program.html, runtime),
    scripts: program.scripts,
  }
}

/**
 * Build the message that runs `content` in a ready shell. React code is
 * transformed by the host's Worker first, so the frame needs no Babel and no
 * `'unsafe-eval'`. Rejects with the transform's error (a syntax error).
 */
export async function buildScriptedFramePush(
  mode: ScriptedFrameMode,
  content: string,
  scripts: readonly ArtifactShellScript[],
  revision: number
): Promise<ArtifactShellInboundMessage> {
  if (mode === "react") {
    const { transformArtifactJsx } = await import("../react-runtime-loader")
    const { code, isModule } = await transformArtifactJsx(content)
    return { type: "render-component", code, isModule, revision }
  }
  return { type: "run-scripts", scripts: [...scripts], revision }
}
