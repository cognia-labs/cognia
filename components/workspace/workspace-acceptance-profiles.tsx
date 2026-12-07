"use client"

/**
 * Acceptance profiles of one workspace, on its Environments tab (ADR-0188 B4,
 * D15; ADR-0268).
 *
 * A change is accepted only on a report produced by a command the project
 * declares in `.cognia/workspace.json`, and only once a person approved that
 * exact command — the approval is bound to the command's hash, so changing the
 * command asks again. Changeset checks (`lib/scm`), an Agent Team's required
 * checks and Router + Fusion delegations all read these approvals, so they are
 * the workspace's, never behind the Router + Fusion switch. This section is
 * where an approval is given and withdrawn, and where a workspace that has
 * nothing to approve says why.
 *
 * The hash shown is the hash sent: `approveAcceptanceProfile` refuses an
 * approval whose hash is no longer the profile's current one, so a command
 * that changed between the render and the click is refused instead of
 * approved unread.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** The listing this section renders, as `acceptanceProfileAvailable` answers it. */
export interface AcceptanceProfileListingView {
  available: boolean
  profiles: readonly {
    profileId: string
    commandHash: string
    source: string
    status: string
    approvedCommandHash?: string
  }[]
  reason: string | null
  message?: string
}

export interface WorkspaceAcceptanceProfilesProps {
  /** The workspace (project) whose declared profiles are listed. */
  projectId: string
  /** Test seams; the defaults reach the acceptance-profile host module. */
  listProfiles?: (projectId: string) => Promise<AcceptanceProfileListingView>
  approveProfile?: (
    projectId: string,
    profileId: string,
    commandHash: string
  ) => Promise<{ ok: boolean; code?: string; message?: string }>
  revokeProfile?: (
    projectId: string,
    profileId: string
  ) => Promise<{ ok: boolean; code?: string; message?: string }>
}

const KNOWN_STATUSES = new Set(["approved", "unapproved", "changed"])
const KNOWN_SOURCES = new Set(["repository", "project"])
const KNOWN_REASONS = [
  "project_not_found",
  "absent",
  "restricted",
  "invalid",
  "approval_pending",
  "fault",
] as const

function isKnownReason(reason: string): reason is (typeof KNOWN_REASONS)[number] {
  return KNOWN_REASONS.some((known) => known === reason)
}
const KNOWN_CODES = new Set([
  "ACCEPTANCE_PROFILE_MISSING",
  "ACCEPTANCE_PROFILE_CHANGED",
  "ACCEPTANCE_PROFILE_UNTRUSTED",
  "ACCEPTANCE_PROFILE_APPROVAL_FAILED",
  "PROJECT_NOT_FOUND",
  "APPROVAL_STORE_FAILED",
])

async function defaultListProfiles(projectId: string): Promise<AcceptanceProfileListingView> {
  const { acceptanceProfileAvailable } =
    await import("@/lib/router-fusion/verify/acceptance-profiles")
  return acceptanceProfileAvailable(projectId)
}

async function defaultApproveProfile(
  projectId: string,
  profileId: string,
  commandHash: string
): Promise<{ ok: boolean; code?: string; message?: string }> {
  const { approveAcceptanceProfile } =
    await import("@/lib/router-fusion/verify/acceptance-profiles")
  return approveAcceptanceProfile(projectId, profileId, commandHash)
}

async function defaultRevokeProfile(
  projectId: string,
  profileId: string
): Promise<{ ok: boolean; code?: string; message?: string }> {
  const { revokeAcceptanceProfile } = await import("@/lib/router-fusion/verify/acceptance-profiles")
  return revokeAcceptanceProfile(projectId, profileId)
}

export function WorkspaceAcceptanceProfiles({
  projectId,
  listProfiles = defaultListProfiles,
  approveProfile = defaultApproveProfile,
  revokeProfile = defaultRevokeProfile,
}: WorkspaceAcceptanceProfilesProps) {
  const t = useTranslations("workspace.acceptanceProfiles")
  const [result, setResult] = useState<{
    forKey: string
    listing: AcceptanceProfileListingView
  } | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)

  const listKey = `${projectId}:${generation}`
  // Render-derived reset: a listing tagged with a stale key reads as "loading"
  // instead of a synchronous setListing inside the effect.
  const listing = result?.forKey === listKey ? result.listing : null

  useEffect(() => {
    let cancelled = false
    const key = listKey
    void listProfiles(projectId)
      .then((next) => {
        if (!cancelled) setResult({ forKey: key, listing: next })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setResult({
          forKey: key,
          listing: {
            available: false,
            profiles: [],
            reason: "fault",
            message: error instanceof Error ? error.message : String(error),
          },
        })
      })
    return () => {
      cancelled = true
    }
  }, [listKey, projectId, listProfiles])

  const reasonText = useCallback(
    (code: string | undefined, message: string | undefined) =>
      code && KNOWN_CODES.has(code)
        ? t(`reason.${code}` as never)
        : t("reason.unknown", { code: message ?? code ?? "" }),
    [t]
  )

  const approve = async (profileId: string, commandHash: string) => {
    setPending(profileId)
    try {
      const result = await approveProfile(projectId, profileId, commandHash)
      if (result.ok) toast.success(t("approved", { profile: profileId }))
      else
        toast.error(
          t("approveFailed", {
            profile: profileId,
            reason: reasonText(result.code, result.message),
          })
        )
    } catch (error) {
      console.error("[workspace] acceptance profile approval failed", error)
      toast.error(
        t("approveFailed", {
          profile: profileId,
          reason: error instanceof Error ? error.message : String(error),
        })
      )
    } finally {
      setPending(null)
      setGeneration((value) => value + 1)
    }
  }

  const revoke = async (profileId: string) => {
    setPending(profileId)
    try {
      const result = await revokeProfile(projectId, profileId)
      if (result.ok) toast.success(t("revoked", { profile: profileId }))
      else
        toast.error(
          t("revokeFailed", { profile: profileId, reason: reasonText(result.code, result.message) })
        )
    } catch (error) {
      console.error("[workspace] acceptance profile revocation failed", error)
      toast.error(
        t("revokeFailed", {
          profile: profileId,
          reason: error instanceof Error ? error.message : String(error),
        })
      )
    } finally {
      setPending(null)
      setGeneration((value) => value + 1)
    }
  }

  return (
    <section
      className="space-y-2"
      aria-labelledby="workspace-acceptance-profiles"
      data-testid="workspace-acceptance-profiles"
    >
      <div>
        <h4 id="workspace-acceptance-profiles" className="text-xs font-medium">
          {t("title")}
        </h4>
        <p className="text-[11px] text-muted-foreground">{t("desc")}</p>
      </div>

      {listing === null ? (
        <p role="status" className="text-[11px] text-muted-foreground">
          {t("loading")}
        </p>
      ) : (
        <>
          {listing.profiles.length === 0 && listing.reason ? (
            <p
              className="text-[11px] text-muted-foreground"
              data-testid="workspace-acceptance-unavailable"
            >
              {isKnownReason(listing.reason)
                ? t(`unavailable.${listing.reason}`, {
                    message: listing.message ?? "",
                  })
                : listing.reason}
            </p>
          ) : null}
          <ul className="space-y-1.5">
            {listing.profiles.map((profile) => {
              const status = KNOWN_STATUSES.has(profile.status) ? profile.status : "unapproved"
              const approved = status === "approved"
              return (
                <li
                  key={profile.profileId}
                  className="flex items-center justify-between gap-3 rounded-lg border border-transparent bg-muted/50 px-3 py-2"
                  data-testid={`workspace-acceptance-profile-${profile.profileId}`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs">{profile.profileId}</span>
                      <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                        {KNOWN_SOURCES.has(profile.source)
                          ? t(`source.${profile.source}` as never)
                          : profile.source}
                      </Badge>
                      <Badge
                        variant={approved ? "outline" : "secondary"}
                        className={cn(
                          "h-4 px-1 text-[10px] font-normal",
                          status === "changed" && "text-amber-600 dark:text-amber-400"
                        )}
                      >
                        {t(`status.${status}` as never)}
                      </Badge>
                    </div>
                    <p className="font-mono text-[10px] text-muted-foreground">
                      {t("hash", { hash: profile.commandHash.slice(0, 12) })}
                      {status === "changed" && profile.approvedCommandHash
                        ? ` · ${t("approvedHash", {
                            hash: profile.approvedCommandHash.slice(0, 12),
                          })}`
                        : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1.5">
                    {approved ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        disabled={pending === profile.profileId}
                        onClick={() => void approve(profile.profileId, profile.commandHash)}
                      >
                        {t("approve")}
                      </Button>
                    )}
                    {status === "unapproved" ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs text-destructive"
                        disabled={pending === profile.profileId}
                        onClick={() => void revoke(profile.profileId)}
                      >
                        {t("revoke")}
                      </Button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </section>
  )
}
