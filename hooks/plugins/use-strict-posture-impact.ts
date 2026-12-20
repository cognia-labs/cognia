"use client"

/**
 * What turning on the `strict` security posture would change — the
 * Governance view's preview: plugins whose wildcard egress (`*`) Strict
 * stops, with the named domains they keep, and declared permissions that
 * would start asking. Plugins that declare no domains are not listed: they
 * have no network under either posture.
 *
 * A live query over the account's plugin rows (manifests and the person's
 * allowlist edits) and saved permission decisions, so it follows installs,
 * uninstalls, allowlist edits and every decision.
 */

import { useLiveQuery } from "dexie-react-hooks"

import {
  loadStrictPostureImpact,
  type StrictPostureImpact,
} from "@/lib/plugin/security/strict-posture-impact"

export interface StrictPostureImpactState {
  /** `null` while loading. */
  impact: StrictPostureImpact | null
  loading: boolean
}

export function useStrictPostureImpact(): StrictPostureImpactState {
  const impact = useLiveQuery(() => loadStrictPostureImpact(), [])
  return { impact: impact ?? null, loading: impact === undefined }
}
