// Apple Silicon release, Bun 1.4.0, Claude SDK 0.3.336. Component budgets
// use signed, unpacked file sizes. A tar.gz is a single compression stream,
// so the whole archive has its own measured baseline. Allow 1% per budget.
const darwinArm64 = {
  applicationBytes: 219_438_170,
  sharedRuntimeBytes: 83_937_374,
  claudeRuntimeBytes: 410_001_328,
  archiveBytes: { full: 271_598_775, slim: 89_862_522 },
}

export function assertCliArtifactSizes(report) {
  const fullBytes = report.variants.full?.archiveBytes
  const slimBytes = report.variants.slim?.archiveBytes
  const violations = []
  if (report.target === "darwin-arm64") {
    for (const [variant, row] of Object.entries(report.variants)) {
      const baseline = {
        ...darwinArm64,
        claudeRuntimeBytes: variant === "full" ? darwinArm64.claudeRuntimeBytes : 0,
        archiveBytes: darwinArm64.archiveBytes[variant],
      }
      for (const [field, bytes] of Object.entries(baseline)) {
        const limit = Math.floor(bytes * 1.01)
        if (!Number.isSafeInteger(row[field]) || row[field] < (bytes ? 1 : 0) || row[field] > limit) {
          violations.push(`macOS arm64 ${variant} ${field}=${row[field]} outside budget (limit ${limit})`)
        }
      }
    }
  }
  if (Number.isFinite(fullBytes) && Number.isFinite(slimBytes)) {
    const reductionRatio = 1 - slimBytes / fullBytes
    report.comparison = { slimReductionRatio: reductionRatio }
    if (reductionRatio < 0.65) {
      violations.push(
        `slim archive is only ${(reductionRatio * 100).toFixed(1)}% smaller than full; expected at least 65%`
      )
    }
  }
  if (violations.length) throw new Error(violations.join("\n"))
  return report
}
