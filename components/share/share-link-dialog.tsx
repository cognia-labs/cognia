"use client"

// Reusable "Share via link" dialog. Given a `buildPayload` thunk (so the
// artifact is only rendered when the user commits), it creates a zero-knowledge
// share link and shows the URL with copy / QR / revoke. Used by chat export,
// workflow export, backup, and A2UI share entry points.
//
// With a `files` source (ADR-0222) it also lets the user carry files from the
// conversation's FileSpace. Every share goes through `createFileShare`, which
// checks the shared-conversation authorization, the effective file-sharing
// policy and the sensitive-file confirmations before anything is uploaded;
// the dialog shows the same policy up front by offering only the lifetimes it
// allows. With `picked` files (the Files page, ADR-0223) the share is those
// files and nothing else, under the same checks.

import { copyTextToClipboard } from "@/hooks/ui/use-copy"
import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { QRCodeSVG } from "qrcode.react"
import { ExternalLinkIcon, Link2Icon, ShieldOffIcon } from "lucide-react"
import type { ChatSession } from "@cognia/agent-config-types"
import { CopyFeedbackIcon } from "@/components/shared/animated-action-icon"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Checkbox } from "@/components/ui/checkbox"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import {
  revokeShareLink,
  ShareFilesTooLargeError,
  ShareFilesUploadError,
  ShareLocalRecordError,
  ShareNotConfiguredError,
  ShareOwnerSyncError,
  SharePayloadTooLargeError,
  ShareRequestError,
  type CreateShareProgress,
  type ShareBuild,
} from "@/lib/share/client"
import { captureDatabaseScope } from "@/lib/db/schema"
import { ShareDeploymentError } from "@/lib/share/capabilities"
import {
  resolveOrganizationShareEndpoint,
  type OrganizationShareEndpoint,
} from "@/lib/share/organization"
import { ShareFileChangedError } from "@/lib/share/blobs"
import { checkShareSelectionLimits } from "@/lib/share/file-selection"
import type { ShareFileEntry, SharePayload } from "@/lib/share/types"
import type { CreatedShare } from "@/lib/share/client"
import {
  createFileShare,
  FileShareRefusedError,
  type FileShareRefusal,
} from "@/lib/filespace/share-files"
import {
  loadEffectiveFileSharingPolicy,
  type EffectiveFileSharingPolicy,
} from "@/lib/filespace/policy"
import { useShareFileSelection } from "@/hooks/share/use-share-file-selection"
import type { FileSpacePath } from "@/types/filespace"
import { PayloadView } from "@/components/share/payload-view"
import {
  ShareFilesField,
  SharePickedFilesField,
  type ShareLinkPickedFiles,
} from "@/components/share/share-files-field"
import type { ShareFileCandidate } from "@/lib/share/file-selection"

export type { ShareLinkPickedFiles }
import { createLogger } from "@cognia/logging"

const log = createLogger("share-link")

const TTL_LABEL: Record<number, string> = {
  3600: "ttl.h1",
  86400: "ttl.h24",
  604800: "ttl.d7",
  2592000: "ttl.d30",
}
const DEFAULT_LIFETIMES = Object.keys(TTL_LABEL).map(Number)
type LimitMode = "unlimited" | "count" | "burn"

const REFUSAL_KEY: Record<FileShareRefusal, string> = {
  "public-snapshots-disabled": "files.refused.publicSnapshotsDisabled",
  "ttl-exceeds-policy": "files.refused.ttlExceedsPolicy",
  "shared-session-forbidden": "files.refused.sharedSessionForbidden",
  "shared-session-unavailable": "files.refused.sharedSessionUnavailable",
  "sensitive-not-confirmed": "files.refused.sensitiveNotConfirmed",
}

/** Where the dialog can take files from, and what the share is made from. */
export interface ShareLinkFilesSource {
  /** The conversation whose FileSpace the files come from. */
  session: Pick<ChatSession, "id" | "collaboration">
  /** Paths ticked when the dialog opens ("Share files…" from the Files panel). */
  initialSelection?: FileSpacePath[]
  /** The share is the files (a `file-bundle`): creating needs at least one. */
  required?: boolean
}

interface Props {
  buildPayload: () => SharePayload | ShareBuild | Promise<SharePayload | ShareBuild>
  /**
   * Caller-supplied identity of the inputs `buildPayload` reads (for example,
   * selected session IDs or export options). When this changes, any open or
   * cached preview is invalidated so publishing cannot reuse a stale preview.
   */
  sourceKey?: string
  /** Optional product-owned summary shown before publishing (for example, selected chats). */
  artifactSummary?: React.ReactNode
  /** Optional content-scope controls shown before publishing (for example, public chat detail toggles). */
  contentOptions?: React.ReactNode
  /** Offer the conversation's files (ADR-0222). */
  files?: ShareLinkFilesSource
  /** All source conversations for multi-conversation shares (checked when attachments/inline media are carried). */
  sessions?: readonly Pick<ChatSession, "id" | "collaboration">[]
  /**
   * Share files picked before the dialog opened, as a `file-bundle` (the
   * Files page, ADR-0223). Like a required `files` source, creating needs at
   * least one. Authorizing the conversations they come from is the caller's,
   * in `buildPayload`, which runs before anything is uploaded.
   */
  picked?: ShareLinkPickedFiles
  /** The link was created, carrying these files. */
  onCreated?: (share: CreatedShare, carried: readonly ShareFileCandidate[]) => void
  trigger?: React.ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Invoked when the user clicks the "open settings" CTA in the unconfigured state. */
  onConfigure?: () => void
}

interface ConfirmedPreview {
  requestId: number
  build: ShareBuild
  /** Shallow copy with preview `files` manifest; never mutates `build.payload`. */
  displayPayload: SharePayload
  included: ShareFileCandidate[]
  confirmedSensitive: ReadonlySet<string>
  selectionKey: string
  sourceKey?: string
}

function asBuild(built: SharePayload | ShareBuild): ShareBuild {
  return "payload" in built ? built : { payload: built, attachments: [] }
}

async function buildPreviewFileEntries(
  included: readonly ShareFileCandidate[],
  attachments: ShareBuild["attachments"]
): Promise<ShareFileEntry[]> {
  const fromSelection: ShareFileEntry[] = included.map((file, index) => ({
    blobId: `preview-file-${index}-${file.path}`,
    path: file.path,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: "",
    chunkSize: 1,
    chunkCount: 0,
    ivPrefix: "",
  }))
  const fromAttachments: ShareFileEntry[] = await Promise.all(
    attachments.map(async (att, index) => {
      const opened = await Promise.resolve()
        .then(() => att.open?.())
        .catch(() => undefined)
      const size = typeof opened?.size === "number" ? opened.size : 0
      return {
        blobId: `preview-attachment-${index}-${att.path}`,
        path: att.path,
        name: att.name,
        size,
        mime: att.mime,
        sha256: "",
        chunkSize: 1,
        chunkCount: 0,
        ivPrefix: "",
      }
    })
  )
  return [...fromSelection, ...fromAttachments]
}

export function ShareLinkDialog({
  buildPayload,
  sourceKey,
  artifactSummary,
  contentOptions,
  files,
  sessions,
  picked,
  onCreated,
  trigger,
  open,
  onOpenChange,
  onConfigure,
}: Props) {
  const t = useTranslations("share")
  const locale = useLocale()
  // Callers either control `open` or hand over a trigger; track the
  // uncontrolled case too so open-time work (the file policy) runs for both.
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open ?? uncontrolledOpen
  const [ttl, setTtl] = useState(604800)
  const [serviceTtl, setServiceTtl] = useState<number>()
  const [limitMode, setLimitMode] = useState<LimitMode>("unlimited")
  const [viewsInput, setViewsInput] = useState("5")
  const maxViews = Number(viewsInput)
  const invalidViews =
    limitMode === "count" &&
    (!Number.isSafeInteger(maxViews) || maxViews < 1 || maxViews > 2147483647)
  const [organization, setOrganization] = useState<OrganizationShareEndpoint | null>(null)
  const [publishForOrg, setPublishForOrg] = useState(false)
  const ownerScope = useRef<ReturnType<typeof captureDatabaseScope> | null>(null)
  const [passphrase, setPassphrase] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null)
  const [notConfigured, setNotConfigured] = useState(false)
  const [created, setCreated] = useState<CreatedShare | null>(null)
  const [createdFiles, setCreatedFiles] = useState(0)
  const [copied, setCopied] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [revoked, setRevoked] = useState(false)
  const [confirmedPreview, setConfirmedPreview] = useState<ConfirmedPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [unavailableMedia, setUnavailableMedia] = useState(0)
  const [selected, setSelected] = useState<FileSpacePath[]>(() => files?.initialSelection ?? [])
  const [confirmedSensitive, setConfirmedSensitive] = useState<ReadonlySet<string>>(new Set())
  const [policy, setPolicy] = useState<EffectiveFileSharingPolicy | null>(null)
  const [progress, setProgress] = useState<CreateShareProgress | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const previewRequestRef = useRef(0)
  const activePreviewOpRef = useRef(0)

  // Reset transient dialog state even when a controlled parent flips `open`
  // from true to false programmatically (bypassing Radix's `onOpenChange`).
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen)
    if (!isOpen) {
      setCreated(null)
      setCreatedFiles(0)
      setError(null)
      setRecoveryCode(null)
      setNotConfigured(false)
      setPublishForOrg(false)
      setServiceTtl(undefined)
      setOrganization(null)
      setCopied(false)
      setRevoked(false)
      setPassphrase("")
      setConfirmedPreview(null)
      setPreviewOpen(false)
      setPreviewing(false)
      setUnavailableMedia(0)
      setProgress(null)
      setSelected(files?.initialSelection ?? [])
      setConfirmedSensitive(new Set())
    }
  }

  const selection = useShareFileSelection(files?.session.id ?? null, selected)
  const candidates = picked ? (picked.files ?? []) : (selection.expanded?.files ?? [])
  const filesPending = picked ? picked.files === undefined : selection.pending
  const filesRequired = Boolean(picked) || files?.required === true
  const included = candidates.filter((file) => !file.sensitive || confirmedSensitive.has(file.path))
  const selectionKey = useMemo(
    () =>
      JSON.stringify([
        files?.session.id ?? null,
        included.map((file) => [file.path, file.size, file.sensitive]),
        [...confirmedSensitive].sort(),
      ]),
    [files?.session.id, included, confirmedSensitive]
  )
  const violations = checkShareSelectionLimits(included)
  const activePreview =
    confirmedPreview &&
    confirmedPreview.selectionKey === selectionKey &&
    confirmedPreview.sourceKey === sourceKey
      ? confirmedPreview
      : null
  const isShowingPreview = previewOpen && activePreview !== null
  const carriesFiles =
    included.length > 0 ||
    (activePreview?.build.attachments.length ?? 0) > 0 ||
    (activePreview?.build.inlinedMediaCount ?? 0) > 0

  // Discard any in-flight preview request whose inputs were superseded or when
  // a controlled parent closes the dialog programmatically.
  useEffect(() => {
    previewRequestRef.current += 1
  }, [sourceKey, selectionKey])

  useEffect(() => {
    if (!isOpen) {
      previewRequestRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    let active = true
    void resolveOrganizationShareEndpoint().then(
      (endpoint) => {
        if (active) setOrganization(endpoint)
      },
      () => {
        if (active) setOrganization(null)
      }
    )
    return () => {
      active = false
    }
  }, [isOpen])

  // The effective policy decides which lifetimes a file share may ask for.
  // Keyed by the conversation (or by there being picked files / batch sessions),
  // not inline object props.
  const filesSessionId = files?.session.id
  const hasBatchSessions = Boolean(sessions && sessions.length > 0)
  const offersFiles = Boolean(filesSessionId) || Boolean(picked) || hasBatchSessions
  useEffect(() => {
    if (!offersFiles || !isOpen) return
    let current = true
    void loadEffectiveFileSharingPolicy().then(
      (loaded) => {
        if (current) setPolicy(loaded)
      },
      (err: unknown) => {
        log.warn("share-file-policy-unavailable", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    )
    return () => {
      current = false
    }
  }, [offersFiles, isOpen])

  const policyTtl = carriesFiles && policy ? policy.policy.maxSnapshotTtlSeconds : Infinity
  const ttlCeiling = Math.min(policyTtl, serviceTtl ?? Infinity)
  const ttlOptions = DEFAULT_LIFETIMES.filter((seconds) => seconds <= ttlCeiling)
  if (
    ttlCeiling > 0 &&
    Number.isFinite(ttlCeiling) &&
    ttlCeiling < DEFAULT_LIFETIMES.at(-1)! &&
    !ttlOptions.includes(ttlCeiling)
  )
    ttlOptions.push(ttlCeiling)
  const effectiveTtl = ttlOptions.includes(ttl) ? ttl : (ttlOptions.at(-1) ?? null)
  const snapshotsForbidden = carriesFiles && policy?.policy.allowPublicSnapshots === false

  const canCreate =
    !invalidViews &&
    !recoveryCode &&
    (!publishForOrg || !!organization) &&
    !busy &&
    !previewing &&
    !filesPending &&
    !selection.failed &&
    !selection.expanded?.truncated &&
    violations.length === 0 &&
    !snapshotsForbidden &&
    effectiveTtl !== null &&
    !(filesRequired && !carriesFiles)

  const reset = () => {
    previewRequestRef.current += 1
    activePreviewOpRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setCreated(null)
    setCreatedFiles(0)
    setError(null)
    setRecoveryCode(null)
    setNotConfigured(false)
    setCopied(false)
    setRevoked(false)
    setPassphrase("")
    setConfirmedPreview(null)
    setPreviewOpen(false)
    setPreviewing(false)
    setUnavailableMedia(0)
    setProgress(null)
    setSelected(files?.initialSelection ?? [])
    setConfirmedSensitive(new Set())
  }

  // Build the payload and render it locally — no server round-trip — so the
  // owner can see exactly what recipients will get before publishing. The
  // built snapshot (including attachments and selected files) is bound to the
  // subsequent Create action unless inputs change.
  const onPreview = async () => {
    const requestId = ++previewRequestRef.current
    const previewOpId = ++activePreviewOpRef.current
    const previewIncluded = [...included]
    const previewConfirmed = new Set(confirmedSensitive)
    const previewSelectionKey = selectionKey
    const previewSourceKey = sourceKey
    setPreviewing(true)
    setError(null)
    try {
      const build = asBuild(await buildPayload())
      const previewFiles = await buildPreviewFileEntries(previewIncluded, build.attachments)
      if (previewRequestRef.current !== requestId) return
      // Mirror `createShareLink`: when `previewFiles` is non-empty it replaces
      // `payload.files` in the encrypted envelope rather than concatenating.
      const displayPayload: SharePayload =
        previewFiles.length > 0 ? { ...build.payload, files: previewFiles } : build.payload
      setUnavailableMedia(build.unavailableMedia ?? 0)
      setConfirmedPreview({
        requestId,
        build,
        displayPayload,
        included: previewIncluded,
        confirmedSensitive: previewConfirmed,
        selectionKey: previewSelectionKey,
        sourceKey: previewSourceKey,
      })
      setPreviewOpen(true)
    } catch (err) {
      if (previewRequestRef.current !== requestId) return
      log.error("share-preview-failed", {
        error: err instanceof Error ? err.message : String(err),
      })
      setError(describeError(err))
    } finally {
      // Unlock unless a *newer* `onPreview` call superseded this one (sourceKey
      // or selectionKey invalidation only bumps `previewRequestRef`, never
      // leaving `previewing` stuck true).
      if (activePreviewOpRef.current === previewOpId) setPreviewing(false)
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next) reset()
    setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  const onToggle = (path: FileSpacePath, checked: boolean) => {
    setSelected((current) =>
      checked
        ? current.includes(path)
          ? current
          : [...current, path]
        : current.filter((candidate) => candidate !== path)
    )
  }

  const onConfirmSensitive = (path: FileSpacePath, confirmed: boolean) => {
    setConfirmedSensitive((current) => {
      const next = new Set(current)
      if (confirmed) next.add(path)
      else next.delete(path)
      return next
    })
  }

  const describeError = (err: unknown): string => {
    if (err instanceof ShareDeploymentError) return t(`deployment.${err.reason}`)
    if (err instanceof FileShareRefusedError) return t(REFUSAL_KEY[err.reason])
    if (err instanceof ShareFilesTooLargeError) return t("files.errorTooLarge")
    if (err instanceof ShareFilesUploadError) {
      if (err.cause instanceof ShareFileChangedError) {
        return t(err.revoked ? "files.errorChanged" : "files.errorChangedNotWithdrawn", {
          path: err.cause.path,
        })
      }
      return err.revoked ? t("files.errorUploadWithdrawn") : t("files.errorUploadNotWithdrawn")
    }
    // Found while the files were being checked, before anything left the device.
    if (err instanceof ShareFileChangedError) {
      return t("files.errorChangedBeforeUpload", { path: err.path })
    }
    if (err instanceof ShareLocalRecordError) {
      return err.revoked ? t("errorRecordWithdrawn") : t("errorRecordNotWithdrawn")
    }
    if (
      err instanceof SharePayloadTooLargeError ||
      (err instanceof ShareRequestError && err.status === 413)
    ) {
      return t("errorTooLarge")
    }
    return t("errorGeneric")
  }

  const onCreate = async () => {
    if (!effectiveTtl || !canCreate) return
    const dbScope = captureDatabaseScope()
    ownerScope.current = dbScope
    // `activePreview` already validates `selectionKey` and `sourceKey`, so
    // retrying after a transient failure keeps publishing the previewed
    // snapshot rather than silently rebuilding unpreviewed content.
    const canReusePreview = activePreview !== null
    // Supersede any in-flight preview so it cannot overwrite state mid-publish.
    previewRequestRef.current += 1
    setPreviewing(false)
    setBusy(true)
    setError(null)
    setRecoveryCode(null)
    setNotConfigured(false)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      let build: ShareBuild
      let filesToSend: ShareFileCandidate[]
      let sensitiveToSend: ReadonlySet<string>
      if (canReusePreview && activePreview) {
        await activePreview.build.revalidate?.()
        build = activePreview.build
        filesToSend = activePreview.included
        sensitiveToSend = activePreview.confirmedSensitive
      } else {
        build = asBuild(await buildPayload())
        filesToSend = included
        sensitiveToSend = confirmedSensitive
      }
      dbScope.assertActive()
      setUnavailableMedia(build.unavailableMedia ?? 0)
      const result = await createFileShare(
        {
          payload: build.payload,
          ttlSeconds: effectiveTtl,
          maxViews: limitMode === "count" ? maxViews : undefined,
          burnAfterRead: limitMode === "burn",
          passphrase: passphrase || undefined,
          session: files?.session,
          sourceSessionId: build.sessionId,
          sessions,
          files: filesToSend,
          attachments: build.attachments,
          inlinedMediaCount: build.inlinedMediaCount,
          confirmedSensitive: sensitiveToSend,
          databaseScope: dbScope,
          onProgress: setProgress,
          signal: controller.signal,
        },
        publishForOrg && organization ? organization : undefined
      )
      dbScope.assertActive()
      setCreatedFiles(filesToSend.length + build.attachments.length)
      setCreated(result)
      if (dbScope.isActive()) onCreated?.(result, filesToSend)
    } catch (err) {
      if (
        canReusePreview &&
        err instanceof Error &&
        /snapshot changed|payload changed|source unavailable/i.test(err.message)
      ) {
        // Clear invalidated preview so the user can rebuild & re-preview cleanly.
        setConfirmedPreview(null)
        setPreviewOpen(false)
      }
      if (
        (err instanceof ShareLocalRecordError || err instanceof ShareFilesUploadError) &&
        !err.revoked
      ) {
        setRecoveryCode(err.code)
        setError(describeError(err))
      } else if (controller.signal.aborted) {
        setError(t("files.cancelled"))
      } else if (err instanceof ShareDeploymentError && err.reason === "ttl") {
        setServiceTtl(err.maxTtlSeconds)
        setError(describeError(err))
      } else if (err instanceof ShareNotConfiguredError) {
        setNotConfigured(true)
      } else {
        log.error("share-create-failed", {
          error: err instanceof Error ? err.message : String(err),
        })
        setError(describeError(err))
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setProgress(null)
      setBusy(false)
    }
  }

  const onCopy = async () => {
    if (!created || revoked || revoking || !ownerScope.current?.isActive()) return
    const ok = await copyTextToClipboard(created.url, { scope: "share" })
    if (!ok) return
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const onRevoke = async () => {
    const code = recoveryCode ?? created?.code
    if (!code || revoked || revoking) return
    setRevoking(true)
    setError(null)
    try {
      ownerScope.current?.assertActive()
      await revokeShareLink(code)
      setRevoked(true)
    } catch (err) {
      log.error("share-revoke-failed", { error: err instanceof Error ? err.message : String(err) })
      if (err instanceof ShareOwnerSyncError && err.remote === "revoked") {
        setRevoked(true)
        setError(t("myShares.revokedSync"))
      } else {
        setRecoveryCode(code)
        setError(t("myShares.revokeFailed"))
      }
    } finally {
      setRevoking(false)
    }
  }

  const progressPercent =
    progress && progress.total > 0 ? Math.floor((progress.done / progress.total) * 100) : 0

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2Icon className="size-4" />
            {t("dialogTitle")}
          </DialogTitle>
          <DialogDescription>{t("dialogDescription")}</DialogDescription>
        </DialogHeader>

        {notConfigured ? (
          <div className="space-y-3 py-2 text-center">
            <ShieldOffIcon className="mx-auto size-8 text-muted-foreground" />
            <p className="font-medium">{t("notConfiguredTitle")}</p>
            <p className="text-sm text-muted-foreground">{t("notConfiguredBody")}</p>
            {onConfigure ? (
              <Button variant="outline" onClick={onConfigure}>
                {t("notConfiguredCta")}
              </Button>
            ) : (
              <Button variant="outline" asChild>
                <Link
                  href="/settings?section=data&dataTab=backup"
                  onClick={() => handleOpenChange(false)}
                >
                  {t("notConfiguredCta")}
                </Link>
              </Button>
            )}
          </div>
        ) : revoked || recoveryCode ? (
          <div className="space-y-2 py-2" role="status">
            {revoked && <p className="text-sm font-medium">{t("revoked")}</p>}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        ) : created ? (
          <div className="space-y-4 py-2">
            <p className="text-sm font-medium">{t("createdTitle")}</p>
            <div className="flex gap-2">
              <Input
                readOnly
                value={created.url}
                aria-label={t("linkLabel")}
                className="font-mono text-xs"
              />
              <Button
                variant="outline"
                size="icon"
                aria-label={t("copy")}
                onClick={() => void onCopy()}
              >
                <CopyFeedbackIcon copied={copied} size={16} />
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t("createdHelp")}</p>
            <p className="text-xs text-muted-foreground">
              {created.expiresAt !== undefined
                ? t("createdExpiry", { date: new Date(created.expiresAt).toLocaleString(locale) })
                : t("expiryUnavailable")}
            </p>
            {createdFiles > 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("files.createdCount", { count: createdFiles })}
              </p>
            ) : null}
            {unavailableMedia > 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("files.unavailableMedia", { count: unavailableMedia })}
              </p>
            ) : null}
            <div className="flex flex-col items-center gap-1">
              <QRCodeSVG value={created.url} size={160} level="M" aria-label={t("scanHint")} />
              <span className="text-xs text-muted-foreground">{t("scanHint")}</span>
            </div>
            {error && <p className="text-center text-sm text-destructive">{error}</p>}
          </div>
        ) : isShowingPreview && activePreview ? (
          <div className="space-y-2 py-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium">{t("view.previewTitle")}</p>
              <Button variant="ghost" size="sm" onClick={() => setPreviewOpen(false)}>
                {t("view.previewClose")}
              </Button>
            </div>
            {(activePreview.build.unavailableMedia ?? unavailableMedia) > 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("files.unavailableMedia", {
                  count: activePreview.build.unavailableMedia ?? unavailableMedia,
                })}
              </p>
            ) : null}
            <div className="max-h-[50vh] overflow-auto rounded-md border border-border p-3">
              <PayloadView payload={activePreview.displayPayload} />
            </div>
            {snapshotsForbidden ? (
              <p className="text-xs text-destructive">
                {t(
                  policy?.orgUnavailable
                    ? "files.policyOrgUnavailable"
                    : "files.refused.publicSnapshotsDisabled"
                )}
              </p>
            ) : null}
            {progress ? (
              <div className="space-y-1" role="status">
                <p className="text-xs text-muted-foreground">
                  {t(progress.phase === "hashing" ? "files.hashing" : "files.uploading", {
                    index: progress.fileIndex + 1,
                    count: progress.fileCount,
                  })}
                </p>
                <Progress value={progressPercent} aria-label={t("files.progressLabel")} />
              </div>
            ) : null}
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        ) : (
          <div className="space-y-4 py-2">
            {artifactSummary}
            {organization && (
              <div className="space-y-1">
                <Label className="flex items-center gap-2">
                  <Checkbox
                    checked={publishForOrg}
                    disabled={busy}
                    onCheckedChange={(next) => setPublishForOrg(next === true)}
                  />
                  {t("organization.choice", { orgId: organization.organization.orgId })}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {publishForOrg ? t("organization.help") : t("organization.personal")}
                </p>
              </div>
            )}
            {contentOptions}
            {picked ? (
              <SharePickedFilesField
                picked={picked}
                confirmedSensitive={confirmedSensitive}
                onConfirmSensitive={onConfirmSensitive}
                violations={violations}
              />
            ) : files ? (
              <ShareFilesField
                selection={selection}
                selected={selected}
                onToggle={onToggle}
                confirmedSensitive={confirmedSensitive}
                onConfirmSensitive={onConfirmSensitive}
                violations={violations}
              />
            ) : null}
            {snapshotsForbidden ? (
              <p className="text-xs text-destructive">
                {t(
                  policy?.orgUnavailable
                    ? "files.policyOrgUnavailable"
                    : "files.refused.publicSnapshotsDisabled"
                )}
              </p>
            ) : null}
            <div className="space-y-1">
              <Label className="text-xs">{t("ttlLabel")}</Label>
              <Select value={effectiveTtl?.toString()} onValueChange={(v) => setTtl(Number(v))}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[...ttlOptions].reverse().map((option) => (
                    <SelectItem key={option} value={String(option)}>
                      {TTL_LABEL[option]
                        ? t(TTL_LABEL[option])
                        : t("ttl.seconds", { seconds: option })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t("ttlHelp")}</p>
              {carriesFiles && policyTtl < DEFAULT_LIFETIMES.at(-1)! ? (
                <p className="text-xs text-muted-foreground">{t("files.ttlLimitedByPolicy")}</p>
              ) : null}
            </div>

            <div className="space-y-1">
              <Label className="text-xs">{t("limitLabel")}</Label>
              <Select value={limitMode} onValueChange={(v) => setLimitMode(v as LimitMode)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="unlimited">{t("limit.unlimited")}</SelectItem>
                  <SelectItem value="count">{t("limit.count")}</SelectItem>
                  <SelectItem value="burn">{t("limit.burn")}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {limitMode === "count" && (
              <div className="space-y-1">
                <Label className="text-xs">{t("maxViewsLabel")}</Label>
                <Input
                  type="number"
                  min={1}
                  max={2147483647}
                  step={1}
                  aria-label={t("maxViewsLabel")}
                  aria-invalid={invalidViews}
                  value={viewsInput}
                  onChange={(e) => setViewsInput(e.target.value)}
                />
                {invalidViews && (
                  <p role="alert" className="text-xs text-destructive">
                    {t("invalidViews")}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-1">
              <Label className="text-xs">{t("passphraseLabel")}</Label>
              <Input
                type="password"
                value={passphrase}
                placeholder={t("passphrasePlaceholder")}
                onChange={(e) => setPassphrase(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t("passphraseHelp")}</p>
            </div>

            {progress ? (
              <div className="space-y-1" role="status">
                <p className="text-xs text-muted-foreground">
                  {t(progress.phase === "hashing" ? "files.hashing" : "files.uploading", {
                    index: progress.fileIndex + 1,
                    count: progress.fileCount,
                  })}
                </p>
                <Progress value={progressPercent} aria-label={t("files.progressLabel")} />
              </div>
            ) : null}

            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        )}

        <DialogFooter>
          {revoked || recoveryCode ? (
            <>
              {!revoked && (
                <Button variant="outline" disabled={revoking} onClick={() => void onRevoke()}>
                  {revoking ? t("revoking") : t("retryWithdrawal")}
                </Button>
              )}
              <Button onClick={() => handleOpenChange(false)}>{t("done")}</Button>
            </>
          ) : created ? (
            <>
              <Button
                variant="ghost"
                onClick={() => void onRevoke()}
                disabled={revoking || revoked}
              >
                {revoking ? t("revoking") : t("revoke")}
              </Button>
              <Button asChild variant="outline">
                <a href={created.url} target="_blank" rel="noreferrer">
                  <ExternalLinkIcon className="mr-1.5 size-4" />
                  {t("openLink")}
                </a>
              </Button>
              <Button onClick={() => handleOpenChange(false)}>{t("done")}</Button>
            </>
          ) : notConfigured ? null : (
            <>
              {busy && progress ? (
                <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
                  {t("files.cancel")}
                </Button>
              ) : null}
              {!isShowingPreview && !filesRequired && (
                <Button
                  variant="outline"
                  onClick={() => void onPreview()}
                  disabled={busy || previewing}
                >
                  {t("view.preview")}
                </Button>
              )}
              <Button onClick={() => void onCreate()} disabled={!canCreate}>
                {busy ? t("creating") : t("createButton")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
