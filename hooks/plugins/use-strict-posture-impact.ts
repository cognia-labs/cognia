"use client"

/**
 * What turning on the `strict` security posture would change — the
 * Governance view's preview: plugins that lose network access for lack of
 * declared domains, and declared permissions that would start asking.
 *
 * A live query over the account's plugin rows and saved permission
 * decisions, so it follows installs, uninstalls and every decision.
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
