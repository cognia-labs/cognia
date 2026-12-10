"use client"

// UI hook for the explicit skills.sh update check + one-click update.
// `checkAll` scans every skills.sh-installed skill and records which ones
// drifted; `updateOne` re-runs the idempotent marketplace install (content,
// resources, and hash are replaced in place).

import { useCallback, useState } from "react"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { listSkills } from "@/lib/db/skills"
import { installMarketplaceItem } from "@/lib/skills/marketplace-install"
import {
  checkSkillsShUpdates,
  marketplaceItemFromSkill,
  type SkillUpdateStatus,
} from "@/lib/skills/skillssh-updates"
import { useSkillsStore } from "@/stores/skills/skills-store"
import type { Skill } from "@cognia/agent-config-types"

export interface UseSkillUpdate {
  /** skillId → status, populated by the last `checkAll` run. */
  statuses: Record<string, SkillUpdateStatus>
  /** Re-check every skills.sh install; resolves to the update count. */
  checkAll: () => Promise<number>
  /** Re-install one skill from its marketplace source. */
  updateOne: (skill: Skill) => Promise<void>
  checking: boolean
  /** Skill id currently being updated, if any. */
  updatingId: string | null
  hasUpdate: (skillId: string) => boolean
}

export function useSkillUpdate(): UseSkillUpdate {
  const [statuses, setStatuses] = useState<Record<string, SkillUpdateStatus>>({})
  const [checking, setChecking] = useState(false)
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const setUpdateAvailable = useSkillsStore((s) => s.setUpdateAvailable)
  const clearUpdateAvailable = useSkillsStore((s) => s.clearUpdateAvailable)

  const checkAll = useCallback(async () => {
    const db = getDb()
    const dbScope = captureDatabaseScope()
    setChecking(true)
    try {
      const skills = await listSkills({ db })
      if (!dbScope.isActive()) return 0
      const results = await checkSkillsShUpdates(skills)
      if (!dbScope.isActive()) return 0
      setStatuses(Object.fromEntries(results.map((r) => [r.skillId, r])))
      // Mirror the boolean flags into the store so list rows + detail pane
      // (which don't own this hook instance) render their badges.
      setUpdateAvailable(
        Object.fromEntries(results.filter((r) => r.hasUpdate).map((r) => [r.skillId, true])),
        Object.fromEntries(
          results
            .filter((r) => r.hasUpdate && r.remoteHash)
            .map((r) => [r.skillId, r.remoteHash as string])
        )
      )
      return results.filter((r) => r.hasUpdate).length
    } finally {
      setChecking(false)
    }
  }, [setUpdateAvailable])

  const updateOne = useCallback(
    async (skill: Skill) => {
      const item = marketplaceItemFromSkill(skill)
      if (!item) {
        throw new Error(`Skill "${skill.name}" was not installed from skills.sh`)
      }
      const expectedHash =
        useSkillsStore.getState().updateRemoteHashes[skill.id] ??
        (statuses[skill.id]?.hasUpdate ? statuses[skill.id]?.remoteHash : undefined)
      if (!expectedHash) {
        throw Object.assign(
          new Error("Check for updates before installing so the reviewed snapshot can be verified"),
          { code: "skill_check_required" }
        )
      }
      const db = getDb()
      const dbScope = captureDatabaseScope()
      setUpdatingId(skill.id)
      try {
        await installMarketplaceItem(item, {
          expectedHash,
          scope: { db, assertActive: dbScope.assertActive },
          updateOnlySkillId: skill.id,
          preserveExistingStatus: true,
        })
        // The row now matches the remote snapshot — clear its update flag.
        clearUpdateAvailable(skill.id)
        setStatuses((s) => {
          const prev = s[skill.id]
          if (!prev) return s
          return { ...s, [skill.id]: { ...prev, hasUpdate: false, currentHash: prev.remoteHash } }
        })
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "skill_deleted"
        ) {
          clearUpdateAvailable(skill.id)
        }
        throw error
      } finally {
        setUpdatingId(null)
      }
    },
    [clearUpdateAvailable, statuses]
  )

  const hasUpdate = useCallback(
    (skillId: string) => statuses[skillId]?.hasUpdate === true,
    [statuses]
  )

  return { statuses, checkAll, updateOne, checking, updatingId, hasUpdate }
}
