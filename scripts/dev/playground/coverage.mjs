/**
 * Live repository E2E health and Journey Playground coverage inventory.
 *
 * Derives every count directly from checked-in `tests/e2e/**\/*.spec.ts`,
 * `.storybook/quality-stories.json`, `scripts/e2e/governance-exceptions.json`,
 * and `journeys.json` — never relies on frozen historical prose totals.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { DEFAULT_CATALOG_PATH, loadCatalog } from "./adapters.mjs"

const TEST_CALL_RE = /\btest(?:\.(?:only|skip|fixme|fail|slow))?\s*\(\s*(["'`])([\s\S]*?)\1/g

function walkSpecs(rootDir) {
  if (!existsSync(rootDir)) return []
  const files = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.endsWith(".spec.ts")) files.push(full)
    }
  }
  return files.sort()
}

function parseSpecMetadata(source) {
  let testCount = 0
  const tags = { smoke: 0, critical: 0, a11y: 0, visual: 0, untagged: 0 }
  for (const match of source.matchAll(TEST_CALL_RE)) {
    const title = match[2]
    testCount += 1
    const hasSmoke = /@smoke\b/.test(title)
    const hasCritical = /@critical\b/.test(title)
    const hasA11y = /@a11y\b/.test(title)
    const hasVisual = /@visual\b/.test(title)
    if (hasSmoke) tags.smoke += 1
    if (hasCritical) tags.critical += 1
    if (hasA11y) tags.a11y += 1
    if (hasVisual) tags.visual += 1
    if (!hasSmoke && !hasCritical && !hasA11y && !hasVisual) tags.untagged += 1
  }
  const hasPlaygroundAnnotation =
    source.includes('"playground-case"') || source.includes("'playground-case'")
  return { testCount, tags, hasPlaygroundAnnotation }
}

/**
 * Audit the repository's E2E specs, Storybook quality selection, governance
 * debt ledger, and Journey Playground coverage. Pure-ish over `repoRoot`.
 */
export function auditE2eSystem({ repoRoot, catalogPath = DEFAULT_CATALOG_PATH, now = new Date() }) {
  const catalog = loadCatalog(catalogPath)
  const e2eRoot = path.join(repoRoot, "tests/e2e")
  const specFiles = walkSpecs(e2eRoot)

  const mappedSpecSet = new Set(
    catalog.journeys.flatMap((j) => j.playwrightTargets.map((t) => t.file.replaceAll("\\", "/")))
  )

  const byArea = {}
  const tierCounts = { smoke: 0, critical: 0, a11y: 0, visual: 0, untagged: 0 }
  let totalTests = 0
  const unmappedPrioritySpecs = []

  for (const full of specFiles) {
    const rel = path.relative(repoRoot, full).replaceAll("\\", "/")
    const parts = rel.split("/")
    const area = parts.length >= 4 ? parts[2] : "root"
    const meta = parseSpecMetadata(readFileSync(full, "utf8"))

    byArea[area] = (byArea[area] ?? 0) + 1
    totalTests += meta.testCount
    for (const key of Object.keys(tierCounts)) tierCounts[key] += meta.tags[key]

    if (
      !mappedSpecSet.has(rel) &&
      area !== "storybook" &&
      area !== "playground" &&
      (meta.tags.smoke > 0 || meta.tags.critical > 0)
    ) {
      unmappedPrioritySpecs.push({
        file: rel,
        area,
        smoke: meta.tags.smoke,
        critical: meta.tags.critical,
      })
    }
  }

  // Storybook quality selection count
  let storybookQualityFiles = 0
  const qualityPath = path.join(repoRoot, ".storybook/quality-stories.json")
  if (existsSync(qualityPath)) {
    try {
      const parsed = JSON.parse(readFileSync(qualityPath, "utf8"))
      if (Array.isArray(parsed)) storybookQualityFiles = parsed.length
    } catch {
      // Keep 0
    }
  }

  // Governance debt ledger
  const ledgerPath = path.join(repoRoot, "scripts/e2e/governance-exceptions.json")
  let governanceEntries = 0
  let governanceOccurrences = 0
  const expiredExceptions = []
  const todayIso = now.toISOString().slice(0, 10)
  if (existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(ledgerPath, "utf8"))
      for (const entry of parsed.exceptions ?? []) {
        governanceEntries += 1
        governanceOccurrences += Number(entry.occurrences ?? 1)
        if (entry.reviewAfter && String(entry.reviewAfter) < todayIso) {
          expiredExceptions.push(`${entry.file} (${entry.rule}, reviewAfter=${entry.reviewAfter})`)
        }
      }
    } catch {
      // Keep defaults
    }
  }

  // Journey catalog summary
  let directRefs = 0
  let relatedRefs = 0
  let unmappedRefs = 0
  let mappedPlaywrightTargets = 0
  let mappedStorybookTargets = 0
  let mappedJestTargets = 0
  let totalCheckpoints = 0
  for (const journey of catalog.journeys) {
    mappedPlaywrightTargets += journey.playwrightTargets.length
    mappedStorybookTargets += journey.storybookTargets.length
    mappedJestTargets += journey.jestTargets.length
    for (const cp of journey.checkpoints) {
      totalCheckpoints += 1
      for (const ref of cp.evidenceRefs) {
        if (ref.relation === "direct") directRefs += 1
        else if (ref.relation === "related") relatedRefs += 1
        else if (ref.relation === "unmapped") unmappedRefs += 1
      }
    }
  }

  return {
    scannedAt: now.toISOString(),
    e2eSpecs: {
      totalFiles: specFiles.length,
      totalTests,
      byArea,
      tiers: tierCounts,
    },
    storybook: {
      qualityStoryFiles: storybookQualityFiles,
      mappedStoryTargets: mappedStorybookTargets,
    },
    governance: {
      debtEntries: governanceEntries,
      debtOccurrences: governanceOccurrences,
      expiredExceptions,
    },
    playground: {
      journeys: catalog.journeys.length,
      playwrightTargets: mappedPlaywrightTargets,
      storybookTargets: mappedStorybookTargets,
      jestTargets: mappedJestTargets,
      checkpoints: totalCheckpoints,
      evidenceRefs: {
        direct: directRefs,
        related: relatedRefs,
        unmapped: unmappedRefs,
      },
    },
    nextCandidates: unmappedPrioritySpecs.slice(0, 10),
  }
}

export function formatCoverageReport(report) {
  const lines = [
    "Cognia E2E System Health & Journey Coverage",
    "===========================================",
    `E2E specs: ${report.e2eSpecs.totalFiles} files, ${report.e2eSpecs.totalTests} tests (@smoke=${report.e2eSpecs.tiers.smoke}, @critical=${report.e2eSpecs.tiers.critical}, @a11y=${report.e2eSpecs.tiers.a11y}, @visual=${report.e2eSpecs.tiers.visual}, regression=${report.e2eSpecs.tiers.untagged})`,
    `Storybook quality selection: ${report.storybook.qualityStoryFiles} story files (${report.storybook.mappedStoryTargets} mapped in Playground)`,
    `Governance debt ledger: ${report.governance.debtEntries} entries (${report.governance.debtOccurrences} occurrences, ${report.governance.expiredExceptions.length} expired)`,
    `Playground journeys: ${report.playground.journeys} journeys · ${report.playground.playwrightTargets} E2E targets · ${report.playground.storybookTargets} Storybook targets · ${report.playground.jestTargets} Jest targets`,
    `Checkpoints: ${report.playground.checkpoints} total (direct=${report.playground.evidenceRefs.direct}, related=${report.playground.evidenceRefs.related}, unmapped=${report.playground.evidenceRefs.unmapped})`,
  ]
  if (report.nextCandidates.length > 0) {
    lines.push("Next @smoke/@critical candidates not yet mapped to Playground:")
    for (const c of report.nextCandidates) {
      lines.push(`  - ${c.file} (@smoke=${c.smoke}, @critical=${c.critical})`)
    }
  }
  return `${lines.join("\n")}\n`
}
