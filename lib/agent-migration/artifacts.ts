/**
 * Artifact preview and apply dispatchers for cross-vendor agent migration.
 *
 * Bridges vendor-specific importers for settings, slash commands, sessions,
 * MCP servers, subagents, skills, and memory into a uniform preview and
 * application interface.
 */

import type { NativeSkill } from "@/lib/skills/host-client"
import type { SessionSummary } from "@/lib/session-import"
import type { SubagentImportDraft } from "@/lib/agents/subagent-importers"
import type {
  MigrationArtifact,
  MigrationArtifactResult,
  MigrationPlan,
  MigrationPreviewCell,
  MigrationVendor,
} from "./types"
import type { PreviewArtifactOutput } from "./run"

/** Injectable preview handlers for each migratable artifact category. */
export interface ArtifactPreviewDeps {
  previewSettings: (vendor: MigrationVendor) => Promise<unknown[]>
  previewCommands: (vendor: MigrationVendor) => Promise<{ drafts: unknown[]; warnings: string[] }>
  previewSessions: (vendor: MigrationVendor) => Promise<SessionSummary[]>
  previewMcp: (vendor: MigrationVendor, cwd?: string) => Promise<PreviewArtifactOutput>
  previewSubagents: (
    vendor: MigrationVendor,
    cwd?: string
  ) => Promise<{ drafts: SubagentImportDraft[]; warnings: string[] }>
  previewSkills: (vendor: MigrationVendor, cwd?: string) => Promise<NativeSkill[]>
  previewMemory: (vendor: MigrationVendor, cwd?: string) => Promise<unknown[]>
}

/** Injectable apply handlers for each migratable artifact category. */
export interface ArtifactApplyDeps {
  applySettings: (
    items: unknown[],
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applyCommands: (
    items: unknown[],
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applySessions: (
    items: unknown[],
    plan: MigrationPlan,
    signal?: AbortSignal
  ) => Promise<MigrationArtifactResult>
  applyMcp: (
    vendor: MigrationVendor,
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applyProjectMcp: (
    cwd: string,
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applyPiProjectMcp?: (
    cwd: string,
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applySubagents: (
    items: unknown[],
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
  applySkills: (
    items: unknown[],
    strategy: MigrationPlan["strategy"]
  ) => Promise<MigrationArtifactResult>
}

async function previewPiProjectMcp(cwd: string): Promise<{
  exists: boolean
  drafts: import("@/lib/db/mcp-servers").McpImportDraft[]
  parseError?: string
}> {
  if (!cwd.trim()) return { exists: false, drafts: [] }
  const [{ joinPath }, { realSessionFs }, { PI_MCP_ADAPTER_AGENT }] = await Promise.all([
    import("@/lib/agents/instructions/paths"),
    import("@/lib/session-import/fs"),
    import("@/lib/mcp/config-adapters/pi-mcp-adapter"),
  ])
  const filePath = joinPath(cwd, ".pi/mcp.json")
  const fs = realSessionFs()
  let raw: string
  try {
    raw = await fs.readTextFile(filePath)
  } catch {
    return { exists: false, drafts: [] }
  }
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
    return { exists: true, drafts: PI_MCP_ADAPTER_AGENT.parse(parsed) }
  } catch (error) {
    return {
      exists: true,
      drafts: [],
      parseError: `${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function scanSubagents(
  vendor: MigrationVendor,
  cwd?: string
): Promise<{ drafts: SubagentImportDraft[]; warnings: string[] }> {
  const [
    { resolveVendorRoots },
    { joinPath },
    { realSessionFs, walkFiles },
    importers,
    { configRootKeyForMigrationVendor, subagentSourceIdForMigrationVendor },
  ] = await Promise.all([
    import("@/lib/agent-roots"),
    import("@/lib/agents/instructions/paths"),
    import("@/lib/session-import/fs"),
    import("@/lib/agents/subagent-importers"),
    import("@/lib/agent-ecosystem/catalog"),
  ])
  const roots = await resolveVendorRoots()
  // `configRootKey`, not the probe roots. OpenCode keeps config and history in
  // different directories, and the ladder this replaced fell through to
  // `opencodeConfigDir` for every non-Claude, non-Codex, non-Pi vendor, which
  // was correct only because OpenCode happened to be the sole remaining case.
  const rootKey = configRootKeyForMigrationVendor(vendor)
  const base = rootKey ? (Object.entries(roots).find(([key]) => key === rootKey)?.[1] ?? "") : ""
  const dirs: string[] = []
  if (base) {
    dirs.push(joinPath(base, "agents"))
    if (vendor === "opencode") dirs.push(joinPath(base, "agent"))
  }
  if (vendor === "codex" && cwd?.trim()) dirs.push(joinPath(cwd, ".codex/agents"))
  if (vendor === "pi" && cwd?.trim()) dirs.push(joinPath(cwd, ".pi/agents"))
  if (vendor === "opencode" && cwd?.trim()) {
    dirs.push(joinPath(cwd, ".opencode/agents"))
    dirs.push(joinPath(cwd, ".opencode/agent"))
  }
  if (dirs.length === 0) return { drafts: [], warnings: ["Source root is unavailable."] }
  // Codex's importer is registered as `codex-cli`. Resolve the adapter before
  // walking so every vendor scans its own accepted extensions (e.g. Codex `.toml`).
  const sourceId = subagentSourceIdForMigrationVendor(vendor)
  if (!sourceId) {
    return { drafts: [], warnings: [`No subagent importer is registered for ${vendor}.`] }
  }
  const adapter = importers.getSubagentAdapter(
    sourceId as Parameters<typeof importers.getSubagentAdapter>[0]
  )
  const exts = adapter.acceptedExtensions.map((ext) => ext.toLowerCase())
  const fs = realSessionFs()
  const seen = new Set<string>()
  const paths: string[] = []
  for (const dir of dirs) {
    for (const candidate of await walkFiles(fs, dir, (name) => {
      const lower = name.toLowerCase()
      return exts.some((ext) => lower.endsWith(ext))
    })) {
      if (seen.has(candidate)) continue
      seen.add(candidate)
      paths.push(candidate)
    }
  }
  const files = []
  const warnings: string[] = []
  for (const path of paths) {
    try {
      files.push({
        filename: path.replace(/\\/g, "/").split("/").pop() ?? path,
        sourcePath: path,
        content: await fs.readTextFile(path),
      })
    } catch (error) {
      warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const parsed = adapter.parse({ files, rootDir: dirs[0] })
  return {
    drafts: parsed.drafts,
    warnings: [...warnings, ...parsed.errors.map((error) => `${error.filename}: ${error.error}`)],
  }
}

async function discoverMemory(vendor: MigrationVendor, cwd?: string): Promise<unknown[]> {
  const [{ resolveVendorRoots }, memory, home, { realSessionFs }] = await Promise.all([
    import("@/lib/agent-roots"),
    import("@/lib/memory/external/discover"),
    import("@/lib/memory/external/home"),
    import("@/lib/session-import/fs"),
  ])
  const resolvedHome = (await home.resolveHome()) ?? ""
  if (!resolvedHome) return []
  const files = await memory.discoverExternalMemory({
    home: resolvedHome,
    roots: cwd ? [cwd] : [],
    cwd,
    platform: home.detectPlatform(),
    fs: realSessionFs(),
    vendorRoots: await resolveVendorRoots(),
  })
  return files.filter((file) => file.agent === vendor)
}

async function defaultPreviewDeps(): Promise<ArtifactPreviewDeps> {
  return {
    previewSettings: async (vendor) =>
      vendor === "oh-my-pi"
        ? []
        : (await import("@/lib/settings-import")).previewSettingsImport(vendor),
    previewCommands: async (vendor) =>
      vendor === "oh-my-pi"
        ? { drafts: [], warnings: [] }
        : (await import("@/lib/commands-import")).previewCommandsImport(vendor),
    previewSessions: async (vendor) => {
      const sessions = await import("@/lib/session-import")
      return sessions.listSessionsForSource(vendor, await sessions.resolveScanInput())
    },
    previewMcp: async (vendor, cwd) => {
      if (vendor === "oh-my-pi") return { items: [], warnings: [] }
      const sync = await import("@/lib/mcp/agent-config-sync")
      const user = await sync.previewAgentImport(vendor === "pi" ? "pi-mcp-adapter" : vendor)
      const project =
        vendor === "claude-code" && cwd
          ? await sync.previewProjectMcpImport(cwd)
          : vendor === "pi" && cwd
            ? await previewPiProjectMcp(cwd)
            : undefined
      return {
        items: [...user.drafts, ...(project?.drafts ?? [])],
        warnings: [user.parseError, project?.parseError].filter(
          (value): value is string => !!value
        ),
        metadata: { project: project?.exists ?? false },
      }
    },
    previewSubagents: scanSubagents,
    previewSkills: async (vendor, cwd) => {
      const hostSkills = await import("@/lib/skills/host-client")
      switch (vendor) {
        case "claude-code":
          return hostSkills.skillsScanNative()
        case "codex": {
          const globalSkills = await hostSkills.skillsScanCodex()
          if (!cwd?.trim()) return globalSkills
          const { joinPath } = await import("@/lib/agents/instructions/paths")
          const projectSkills = await Promise.all([
            hostSkills.skillsScanDir(joinPath(cwd, ".agents/skills")).catch(() => []),
            hostSkills.skillsScanDir(joinPath(cwd, ".codex/skills")).catch(() => []),
          ])
          const seen = new Set(globalSkills.map((skill) => skill.filePath))
          const merged = [...globalSkills]
          for (const list of projectSkills) {
            for (const skill of list) {
              if (!seen.has(skill.filePath)) {
                seen.add(skill.filePath)
                merged.push(skill)
              }
            }
          }
          return merged
        }
        case "opencode": {
          const globalSkills = await hostSkills.skillsScanOpencode()
          if (!cwd?.trim()) return globalSkills
          const { joinPath } = await import("@/lib/agents/instructions/paths")
          const projectSkills = await Promise.all([
            hostSkills.skillsScanDir(joinPath(cwd, ".opencode/skills")).catch(() => []),
            hostSkills.skillsScanDir(joinPath(cwd, ".opencode/skill")).catch(() => []),
          ])
          const seen = new Set(globalSkills.map((skill) => skill.filePath))
          return [
            ...globalSkills,
            ...projectSkills.flat().filter((skill) => {
              if (seen.has(skill.filePath)) return false
              seen.add(skill.filePath)
              return true
            }),
          ]
        }
        case "pi": {
          // Pi discovers skills from `<piAgentDir>/skills` (`~/.pi/agent/skills`),
          // the agent-neutral `~/.agents/skills`, and project `.pi/skills` / `.agents/skills`.
          const [{ resolveHome }, { resolveVendorRoots }, { joinPath }] = await Promise.all([
            import("@/lib/memory/external/home"),
            import("@/lib/agent-roots"),
            import("@/lib/agents/instructions/paths"),
          ])
          const [home, roots] = await Promise.all([resolveHome(), resolveVendorRoots()])
          const dirs = [
            ...(roots.piAgentDir ? [joinPath(roots.piAgentDir, "skills")] : []),
            ...(home ? [joinPath(home, ".agents/skills")] : []),
            ...(cwd?.trim() ? [joinPath(cwd, ".pi/skills"), joinPath(cwd, ".agents/skills")] : []),
          ]
          const seenDirs = new Set<string>()
          const seenSkills = new Set<string>()
          const results: NativeSkill[] = []
          for (const dir of dirs) {
            if (seenDirs.has(dir)) continue
            seenDirs.add(dir)
            const scanned = await hostSkills.skillsScanDir(dir).catch(() => [] as NativeSkill[])
            for (const skill of scanned) {
              if (seenSkills.has(skill.filePath)) continue
              seenSkills.add(skill.filePath)
              results.push(skill)
            }
          }
          return results
        }
        case "oh-my-pi": {
          // oh-my-pi discovers skills from the agent-neutral `.agents/skills` convention.
          const [{ resolveHome }, { joinPath }] = await Promise.all([
            import("@/lib/memory/external/home"),
            import("@/lib/agents/instructions/paths"),
          ])
          const home = (await resolveHome()) ?? ""
          return home ? hostSkills.skillsScanDir(joinPath(home, ".agents/skills")) : []
        }
      }
      // Exhaustive on purpose. This used to fall through to
      // `skillsScanOpencode()`, so any new vendor would have reported
      // OpenCode's skills as its own — a silent wrong answer rather than a
      // visible gap.
      const unhandled: never = vendor
      throw new Error(`no skills scanner registered for vendor: ${String(unhandled)}`)
    },
    previewMemory: discoverMemory,
  }
}

/** Discover and preview items of a single artifact kind for a source vendor. */
export async function previewMigrationArtifact(
  vendor: MigrationVendor,
  artifact: MigrationArtifact,
  context?: { cwd?: string },
  deps?: ArtifactPreviewDeps
): Promise<PreviewArtifactOutput> {
  const resolved = deps ?? (await defaultPreviewDeps())
  if (artifact === "settings")
    return { items: await resolved.previewSettings(vendor), warnings: [] }
  if (artifact === "commands") {
    const preview = await resolved.previewCommands(vendor)
    return { items: preview.drafts, warnings: preview.warnings }
  }
  if (artifact === "sessions")
    return { items: await resolved.previewSessions(vendor), warnings: [] }
  if (artifact === "mcp") return resolved.previewMcp(vendor, context?.cwd)
  if (artifact === "subagents") {
    const preview = await resolved.previewSubagents(vendor, context?.cwd)
    return { items: preview.drafts, warnings: preview.warnings }
  }
  if (artifact === "skills")
    return { items: await resolved.previewSkills(vendor, context?.cwd), warnings: [] }
  return { items: await resolved.previewMemory(vendor, context?.cwd), warnings: [] }
}

function normalizeMcpResult(value: {
  created?: number
  updated?: number
  skipped?: number
  errored?: Array<{ error: string }>
  imported?: number
  warnings?: string[]
}): MigrationArtifactResult {
  return {
    imported: value.imported ?? value.created ?? 0,
    updated: value.updated ?? 0,
    skipped: value.skipped ?? 0,
    warnings: value.warnings ?? value.errored?.map((item) => item.error) ?? [],
  }
}

async function defaultApplyDeps(): Promise<ArtifactApplyDeps> {
  return {
    applySettings: async (items, strategy) => {
      const { applySettingsImport } = await import("@/lib/settings-import/apply")
      const drafts = items as import("@/lib/settings-import").SettingsImportDraft[]
      const result = await applySettingsImport(
        drafts,
        drafts.map((draft) => draft.id),
        strategy
      )
      return { imported: result.applied, skipped: result.skipped, warnings: result.warnings }
    },
    applyCommands: async (items, strategy) => {
      const { applyCommandsImport } = await import("@/lib/commands-import/apply")
      const result = await applyCommandsImport(
        items as import("@/lib/commands-import").CommandImportDraft[],
        strategy
      )
      return {
        imported: result.imported,
        updated: result.updated,
        skipped: result.skipped,
        warnings: [...result.warnings, ...result.failed.map((failure) => failure.error)],
      }
    },
    applySessions: async (items, plan, signal) => {
      const sessions = await import("@/lib/session-import")
      const refs = (items as SessionSummary[]).map((summary) => summary.ref)
      const result = await sessions.importSessions(
        refs,
        await sessions.resolveScanInput(),
        plan.projectId,
        { signal }
      )
      return {
        imported: result.sessions,
        warnings: (result.failures ?? []).map(
          (failure) =>
            `${failure.ref.sourceId}:${failure.ref.originalSessionId}: ${failure.message ?? failure.code}`
        ),
      }
    },
    applyMcp: async (vendor, strategy) =>
      vendor === "oh-my-pi"
        ? { imported: 0, skipped: 0, warnings: [] }
        : normalizeMcpResult(
            await (
              await import("@/lib/mcp/agent-config-sync")
            ).importFromAgent(vendor === "pi" ? "pi-mcp-adapter" : vendor, strategy)
          ),
    applyProjectMcp: async (cwd, strategy) =>
      normalizeMcpResult(
        await (await import("@/lib/mcp/agent-config-sync")).importFromProjectMcp(cwd, strategy)
      ),
    applyPiProjectMcp: async (cwd, strategy) => {
      const preview = await previewPiProjectMcp(cwd)
      if (!preview.exists) return { imported: 0, skipped: 0, warnings: [] }
      if (preview.parseError) return { imported: 0, skipped: 0, warnings: [preview.parseError] }
      const { bulkImportMcpServers } = await import("@/lib/db/mcp-servers")
      return normalizeMcpResult(
        await bulkImportMcpServers(preview.drafts, strategy, "project-import")
      )
    },
    applySubagents: async (items, strategy) => {
      const { applySubagentImport } = await import("@/lib/agents/subagent-importers/apply")
      const result = await applySubagentImport({
        drafts: items as SubagentImportDraft[],
        target: "subagent-template",
        strategy,
      })
      return {
        imported: result.imported,
        updated: result.overwritten,
        skipped: result.skipped,
        warnings: result.failed.map((failure) => failure.error),
      }
    },
    applySkills: async (items, strategy) => {
      const [{ parseSkillMarkdown }, { bulkImportSkills }] = await Promise.all([
        import("@/lib/skills/markdown-io"),
        import("@/lib/db/skills"),
      ])
      const drafts = (items as NativeSkill[]).map((skill) => ({
        ...parseSkillMarkdown(skill.content, { fallbackName: skill.dirName }).draft,
        source: "imported" as const,
      }))
      const result = await bulkImportSkills(drafts, strategy)
      return {
        imported: result.created,
        updated: result.updated,
        skipped: result.skipped,
        warnings: result.errored.map((failure) => failure.error),
      }
    },
  }
}

/** Apply a previewed artifact cell according to the migration plan and strategy. */
export async function applyMigrationArtifact(
  vendor: MigrationVendor,
  artifact: MigrationArtifact,
  cell: MigrationPreviewCell,
  plan: MigrationPlan,
  signal?: AbortSignal,
  deps?: ArtifactApplyDeps
): Promise<MigrationArtifactResult> {
  const resolved = deps ?? (await defaultApplyDeps())
  if (artifact === "settings") return resolved.applySettings(cell.items, plan.strategy)
  if (artifact === "commands") return resolved.applyCommands(cell.items, plan.strategy)
  if (artifact === "sessions") return resolved.applySessions(cell.items, plan, signal)
  if (artifact === "subagents") return resolved.applySubagents(cell.items, plan.strategy)
  if (artifact === "skills") return resolved.applySkills(cell.items, plan.strategy)
  if (artifact === "mcp") {
    const user = await resolved.applyMcp(vendor, plan.strategy)
    if (!plan.cwd) return user
    const project =
      vendor === "claude-code"
        ? await resolved.applyProjectMcp(plan.cwd, plan.strategy)
        : vendor === "pi" && resolved.applyPiProjectMcp
          ? await resolved.applyPiProjectMcp(plan.cwd, plan.strategy)
          : undefined
    if (!project) return user
    return {
      imported: user.imported + project.imported,
      updated: (user.updated ?? 0) + (project.updated ?? 0),
      skipped: (user.skipped ?? 0) + (project.skipped ?? 0),
      warnings: [...user.warnings, ...project.warnings],
    }
  }
  return { imported: 0, skipped: cell.count, warnings: cell.warnings }
}
