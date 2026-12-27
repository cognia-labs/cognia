"use client"

/**
 * One access request as somebody who can decide it sees it: who asks for what,
 * why, and the decision. What is granted starts as what was asked for; the
 * reviewer can change the permission, set an end date and say why. Nobody can
 * be let into something in the Trash, so that one can only be denied.
 */

import { useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { CheckIcon, SlidersHorizontalIcon, XIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { TeamFileAccessRequest, TeamFileGrantPermission } from "@/types/team-files"

const DAY_MS = 24 * 60 * 60 * 1000
/** The server's own limit on a review note. */
export const REVIEW_NOTE_MAX = 500

export interface AccessRequestDecision {
  decision: "approve" | "deny"
  permission?: TeamFileGrantPermission
  expiresAt?: number
  note?: string
}

export interface AccessRequestReviewProps {
  request: TeamFileAccessRequest
  requesterName?: string
  /** What is asked for, where the list is not already about one file. */
  resource?: React.ReactNode
  /** A decision is being sent, for this request or another. */
  busy: boolean
  onDecide: (decision: AccessRequestDecision) => void
}

export function AccessRequestReview({
  request,
  requesterName,
  resource,
  busy,
  onDecide,
}: AccessRequestReviewProps) {
  const t = useTranslations("teamFiles")
  const format = useFormatter()
  const optionsId = useId()
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [permission, setPermission] = useState<TeamFileGrantPermission>(request.requestedPermission)
  const [expiryDays, setExpiryDays] = useState("never")
  const [note, setNote] = useState("")
  const trimmedNote = note.trim()
  const unavailable = request.resourceTrashed || !request.resourcePath
  const unavailableId = useId()

  const approve = () =>
    onDecide({
      decision: "approve",
      permission,
      ...(expiryDays === "never" ? {} : { expiresAt: Date.now() + Number(expiryDays) * DAY_MS }),
      ...(trimmedNote ? { note: trimmedNote } : {}),
    })
  const deny = () => onDecide({ decision: "deny", ...(trimmedNote ? { note: trimmedNote } : {}) })

  return (
    <div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 truncate font-medium" title={request.requesterUserId}>
            {requesterName ?? request.requesterUserId}
          </span>
          <Badge variant="outline">{t(`access.permissions.${request.requestedPermission}`)}</Badge>
          <span className="text-xs text-muted-foreground">
            {format.dateTime(request.createdAt, { dateStyle: "medium" })}
          </span>
        </div>
        {resource}
        {request.reason ? (
          <p className="mt-1 text-xs break-words text-muted-foreground">{request.reason}</p>
        ) : null}
        {unavailable ? (
          <p
            id={unavailableId}
            className="mt-1 text-xs text-muted-foreground"
            data-testid={`team-access-unavailable-${request.id}`}
          >
            {t(request.resourcePath ? "access.review.inTrash" : "access.review.gone")}
          </p>
        ) : null}
      </div>

      {optionsOpen ? (
        <div id={optionsId} className="flex flex-wrap items-center gap-2">
          <Select
            value={permission}
            onValueChange={(value) => setPermission(value as TeamFileGrantPermission)}
          >
            <SelectTrigger
              className="w-28"
              aria-label={t("access.review.permission")}
              data-testid={`team-access-review-permission-${request.id}`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="read">{t("access.permissions.read")}</SelectItem>
              <SelectItem value="write">{t("access.permissions.write")}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={expiryDays} onValueChange={setExpiryDays}>
            <SelectTrigger
              className="w-36"
              aria-label={t("access.review.expiry")}
              data-testid={`team-access-review-expiry-${request.id}`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="never">{t("access.expiry.never")}</SelectItem>
              <SelectItem value="7">{t("access.expiry.days", { days: 7 })}</SelectItem>
              <SelectItem value="30">{t("access.expiry.days", { days: 30 })}</SelectItem>
              <SelectItem value="90">{t("access.expiry.days", { days: 90 })}</SelectItem>
            </SelectContent>
          </Select>
          <Input
            className="min-w-48 flex-1"
            value={note}
            maxLength={REVIEW_NOTE_MAX}
            aria-label={t("access.review.note")}
            placeholder={t("access.review.note")}
            onChange={(event) => setNote(event.target.value)}
            data-testid={`team-access-review-note-${request.id}`}
          />
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          className="pointer-coarse:h-11"
          disabled={busy || unavailable}
          aria-describedby={unavailable ? unavailableId : undefined}
          onClick={approve}
          data-testid={`team-access-approve-${request.id}`}
        >
          <CheckIcon aria-hidden />
          {t("access.approve")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="pointer-coarse:h-11"
          disabled={busy}
          onClick={deny}
          data-testid={`team-access-deny-${request.id}`}
        >
          <XIcon aria-hidden />
          {t("access.deny")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto text-muted-foreground pointer-coarse:h-11"
          aria-expanded={optionsOpen}
          aria-controls={optionsOpen ? optionsId : undefined}
          onClick={() => setOptionsOpen((value) => !value)}
          data-testid={`team-access-review-options-${request.id}`}
        >
          <SlidersHorizontalIcon aria-hidden />
          {t("access.review.options")}
        </Button>
      </div>
    </div>
  )
}
