// Marketplace adapter for skills.sh ("The Agent Skills Directory").
//
// Two API surfaces:
//   - Anonymous CLI endpoints (the same ones `npx skills` uses): search,
//     snapshot download, and the add-skill.vercel.sh security audit. These
//     work with zero configuration.
//   - OIDC-protected `/api/v1` endpoints: leaderboard views (all-time /
//     trending / hot), curated collections, and detail-with-hash. Enabled
//     when the user pastes a Vercel OIDC token into Settings
//     (`AppSettings.skillsShToken`); a 401 surfaces as `SkillsShTokenError`
//     so callers can fall back to the anonymous surface.
//
// All requests route through `skillssh-http.ts` (Tauri proxy / CapacitorHttp
// / fetch) because skills.sh sends no CORS headers.

import { useSettingsStore } from "@/stores/settings"
import { skillsHttpGetJson } from "./skillssh-http"
import { createSkillsShClient } from "./marketplace-client"

export { SKILLS_SH_BASE_URL, SkillsShTokenError, parseSkillsShTriple } from "./marketplace-client"
export type {
  SkillsShLeaderboardView,
  SkillsShRisk,
  SkillsShAuditProvider,
  SkillsShAudit,
  SkillsShFile,
  SkillsShDetail,
  SkillsShRef,
  SkillsShQuery,
  SkillsShLeaderboardPage,
  SkillsShCuratedOwner,
} from "./marketplace-client"

export function getSkillsShToken(): string | null {
  const settings = useSettingsStore.getState().settings
  const token = settings?.skillsShToken?.trim()
  return token || null
}

export function hasSkillsShToken(): boolean {
  return getSkillsShToken() !== null
}

export const {
  fetchSkillsShItems,
  fetchSkillsShLeaderboard,
  fetchSkillsShCurated,
  fetchSkillsShDetail,
  fetchSkillsShAudit,
  fetchSkillsShSkillContent,
} = createSkillsShClient(skillsHttpGetJson, getSkillsShToken)
