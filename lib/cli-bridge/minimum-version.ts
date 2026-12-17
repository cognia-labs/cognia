/**
 * Compare a detected version string against a minimum semver constraint.
 * Lenient: extracts the first `x.y.z` it finds in the version output
 * (CLIs print "cognia 0.1.0", "git version 2.43.0", etc.) and does a
 * numeric triple compare. Returns true when no constraint is given or
 * the parse fails (presence is enough — the gate is advisory, not a
 * hard semver lock).
 */
export function satisfiesMinVersion(detectedVersion: string | null, minVersion?: string): boolean {
  if (!minVersion) return true
  if (!detectedVersion) return false
  const got = extractSemver(detectedVersion)
  const want = extractSemver(minVersion)
  if (!got || !want) return true
  for (let i = 0; i < 3; i++) {
    if (got[i] > want[i]) return true
    if (got[i] < want[i]) return false
  }
  return true
}

function extractSemver(s: string): [number, number, number] | null {
  const m = s.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}
