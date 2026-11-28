#!/usr/bin/env node
/**
 * Write the package-owned rows of `protocol/agent-capabilities.json`
 * (ADR-0217).
 *
 * A protocol implemented by an integration package authors its capability row,
 * and its presets their refinements, in that package's `./manifest`; the merge
 * rules live in `lib/agent-ecosystem/capability-catalog.ts`. The hook rows of
 * Cognia's own runtimes come from `lib/ai/agent/execution/hooks/entry-point-effects.ts`,
 * the tool-kind table (`hookToolKinds`) from the hooks kernel, and the SDK version the
 * built-in agent runs hooks on (`hookRuntimeVersions`) from `sidecar/package.json`. The JSON stays the
 * ADR-0090 manifest the renderer, CLI, TUI and gates read, so it is generated
 * here and gated with `--check` (run by `pnpm audit:agent-capabilities`).
 *
 * Usage:
 *   node scripts/build/gen-agent-capabilities.mjs          # write the manifest
 *   node scripts/build/gen-agent-capabilities.mjs --check  # fail if it drifted
 */

import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { loadTsExports, readText, renderJson, REPO_ROOT, writeOrCheck } from "./lib/generated-json.mjs"

const MANIFEST = join(REPO_ROOT, "protocol/agent-capabilities.json")

export async function renderCapabilities() {
  const {
    mergeIntegrationCapabilityRows,
    INTEGRATION_CAPABILITIES,
    HOOK_ENTRY_POINTS,
    BUILTIN_TOOL_PREFIX,
    DECLARED_TOOL_KIND_ALIASES,
    NATIVE_TOOL_KINDS,
  } = await loadTsExports(`
    export {
      mergeIntegrationCapabilityRows,
      INTEGRATION_CAPABILITIES,
    } from "@/lib/agent-ecosystem/capability-catalog"
    export { HOOK_ENTRY_POINTS } from "@/lib/ai/agent/execution/hooks/entry-point-effects"
    export {
      BUILTIN_TOOL_PREFIX,
      DECLARED_TOOL_KIND_ALIASES,
      NATIVE_TOOL_KINDS,
    } from "@cognia/hooks-kernel"
  `)
  const current = readText(MANIFEST)
  // The SDK the built-in agent runs hooks on, as this build pins it (F08).
  const sidecar = JSON.parse(readText(join(REPO_ROOT, "sidecar/package.json")))
  const claudeAgentSdk = sidecar.dependencies?.["@anthropic-ai/claude-agent-sdk"]
  if (typeof claudeAgentSdk !== "string")
    throw new Error("sidecar/package.json does not pin @anthropic-ai/claude-agent-sdk")
  const merged = mergeIntegrationCapabilityRows(JSON.parse(current), INTEGRATION_CAPABILITIES, {
    hookEntryPoints: HOOK_ENTRY_POINTS,
    hookToolKinds: {
      builtinToolPrefix: BUILTIN_TOOL_PREFIX,
      aliases: DECLARED_TOOL_KIND_ALIASES,
      tools: NATIVE_TOOL_KINDS,
    },
    hookRuntimeVersions: { "claude-agent-sdk": claudeAgentSdk },
  })
  return { current, next: await renderJson(MANIFEST, merged) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { current, next } = await renderCapabilities()
  process.exitCode = writeOrCheck(MANIFEST, current, next, {
    check: process.argv.includes("--check"),
    label: "gen-agent-capabilities",
    hint: "Edit package-owned rows in packages/agent-<id>/src/manifest.ts, then run: pnpm gen:agent-capabilities",
  })
}
