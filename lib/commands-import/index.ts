import { joinPath } from "@/lib/agents/instructions/paths"
import type { VendorRoots } from "@/lib/agent-roots"
import type { SessionFs } from "@/lib/session-import/types"
import { commandsFromCodexFiles } from "./codex"
import { commandsFromOpencodeFiles } from "./opencode"
import { commandsFromPiFiles } from "./pi"
import type { CommandsImportPreview, CommandsSourceId, CommandSourceFile } from "./types"

export interface CommandsImportPreviewDeps {
  roots: () => Promise<VendorRoots>
  fs: SessionFs
  walkFiles: (
    fs: SessionFs,
    root: string,
    predicate: (name: string) => boolean
  ) => Promise<string[]>
}

async function defaultDeps(): Promise<CommandsImportPreviewDeps> {
  const [{ resolveVendorRoots }, { realSessionFs, walkFiles }] = await Promise.all([
    import("@/lib/agent-roots"),
    import("@/lib/session-import/fs"),
  ])
  return { roots: resolveVendorRoots, fs: realSessionFs(), walkFiles }
}

export async function previewCommandsImport(
  source: CommandsSourceId,
  deps?: CommandsImportPreviewDeps
): Promise<CommandsImportPreview> {
  if (source === "claude-code") {
    return { source, shared: true, drafts: [], warnings: [] }
  }
  const resolved = deps ?? (await defaultDeps())
  const roots = await resolved.roots()
  const baseRoot =
    source === "codex"
      ? roots.codexHome
      : source === "pi"
        ? roots.piAgentDir
        : roots.opencodeConfigDir
  if (!baseRoot) {
    return { source, shared: false, drafts: [], warnings: ["Source root is unavailable."] }
  }
  // Codex and Pi both call the directory `prompts`; OpenCode uses `commands`
  // (plus legacy singular `command`).
  const rootsToScan =
    source === "opencode"
      ? [joinPath(baseRoot, "commands"), joinPath(baseRoot, "command")]
      : [joinPath(baseRoot, "prompts")]
  const files: CommandSourceFile[] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  const drafts = []
  for (const root of rootsToScan) {
    const paths = await resolved.walkFiles(resolved.fs, root, (name) =>
      /\.(md|markdown)$/i.test(name)
    )
    const rootFiles: CommandSourceFile[] = []
    for (const path of paths) {
      if (seen.has(path)) continue
      seen.add(path)
      try {
        const entry = { path, content: await resolved.fs.readTextFile(path) }
        files.push(entry)
        rootFiles.push(entry)
      } catch (error) {
        warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    drafts.push(
      ...(source === "codex"
        ? commandsFromCodexFiles(root, rootFiles)
        : source === "pi"
          ? commandsFromPiFiles(root, rootFiles)
          : commandsFromOpencodeFiles(root, rootFiles))
    )
  }
  return { source, shared: false, drafts, warnings }
}

export * from "./types"
