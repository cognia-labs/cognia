"use client"

/**
 * Seat several organization members in several shared workspaces at once.
 *
 * The role and the end apply to new seats only, and default to a member seat
 * that lasts. Whoever already sits in a chosen workspace keeps the seat they
 * have, and the server says which seat that is: this list was read earlier and
 * may be out of date.
 */

import { useEffect, useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { seatEndAt, SeatTermSelect, type SeatTerm } from "@/components/workspace/seat-term-select"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"
import type { CollabWorkspace } from "@/lib/collab/client"
import type { SeatAssignmentResult } from "@/lib/collab/membership-admin"
import { sharedWorkspaceStateOf } from "@/lib/collab/shared-workspaces"
import { WORKSPACE_ROLES, type WorkspaceRole } from "@/types/identity"

/** Results in the order they matter: what was done, what stayed, what is left to do. */
const OUTCOMES = ["assigned", "existing", "failed"] as const

export interface SeatAssignmentDialogProps {
  admin: Pick<MembershipAdminState, "busy" | "assignWorkspaceSeats">
  context: NonNullable<MembershipAdminState["context"]>
  /** Who to seat: name by user id. */
  people: ReadonlyMap<string, string>
  /** `complete` once anything was sent. */
  onClose: (complete: boolean) => void
}

export function SeatAssignmentDialog({
  admin,
  context,
  people,
  onClose,
}: SeatAssignmentDialogProps) {
  const t = useTranslations("organization.people")
  const tMembers = useTranslations("workspace.members")
  const common = useTranslations("common")
  const format = useFormatter()
  const roleId = useId()
  const termId = useId()
  // Who the results are about must not follow a roster refresh behind the dialog.
  const [names] = useState(people)
  const [workspaces, setWorkspaces] = useState<CollabWorkspace[] | null>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [role, setRole] = useState<WorkspaceRole>("member")
  const [term, setTerm] = useState<SeatTerm>("none")
  const [error, setError] = useState<MembershipAdminFailure | null>(null)
  const [results, setResults] = useState<SeatAssignmentResult[] | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void context.client.listWorkspaces(context.orgId, { signal }).then(
      (rows) => {
        if (!signal.aborted)
          setWorkspaces(rows.filter((row) => sharedWorkspaceStateOf(row) === "active"))
      },
      (cause) => {
        if (!signal.aborted) setError(toMembershipAdminFailure(cause))
      }
    )
    return () => controller.abort()
  }, [context])
  const describe = (cause: MembershipAdminFailure) => {
    const { key, values } = membershipFailureMessage(cause)
    return tMembers(key, values)
  }
  const assign = async () => {
    setError(null)
    const expiresAt = seatEndAt(term, Date.now())
    try {
      setResults(
        await admin.assignWorkspaceSeats({
          userIds: [...names.keys()],
          workspaceIds: chosen,
          role,
          ...(expiresAt === null ? {} : { expiresAt }),
          reason: t("reason.assigned"),
        })
      )
    } catch (cause) {
      setError(toMembershipAdminFailure(cause))
    }
  }
  const workspaceNames = new Map(workspaces?.map((row) => [row.id, row.name]))
  const line = (result: SeatAssignmentResult) => {
    const args = {
      person: names.get(result.userId) || result.userId,
      workspace: workspaceNames.get(result.workspaceId) || result.workspaceId,
    }
    if (result.status === "failed") {
      return t("assignFailure", {
        ...args,
        message: describe(toMembershipAdminFailure(result.cause)),
      })
    }
    return t("assignSeat", {
      ...args,
      role: tMembers(`role.${result.role}`),
      term: result.expiresAt
        ? tMembers("seatEnds", {
            date: format.dateTime(new Date(result.expiresAt), { dateStyle: "medium" }),
          })
        : tMembers("inviteDialog.seatTermNone"),
    })
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !admin.busy) onClose(!!results)
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogTitle>{t("assignOpen", { count: names.size })}</DialogTitle>
        <DialogDescription>
          {t("assignHint", { names: [...names.values()].join(", ") })}
        </DialogDescription>
        {error ? (
          <p role="alert" className="text-destructive">
            {describe(error)}
          </p>
        ) : null}
        {results ? (
          <div className="flex flex-col gap-3 text-sm">
            {OUTCOMES.map((outcome) => {
              const rows = results.filter((result) => result.status === outcome)
              if (!rows.length) return null
              return (
                <section key={outcome} data-testid={`assign-${outcome}`}>
                  <h3 className="font-medium">{t(`assignGroup.${outcome}`)}</h3>
                  <ul className={outcome === "failed" ? "text-destructive" : undefined}>
                    {rows.map((result) => (
                      <li key={JSON.stringify([result.userId, result.workspaceId])}>
                        {line(result)}
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </div>
        ) : workspaces ? (
          workspaces.length ? (
            <>
              <div className="flex flex-col gap-2">
                {workspaces.map((row) => (
                  <label key={row.id} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      aria-label={row.name || row.id}
                      disabled={admin.busy}
                      checked={chosen.includes(row.id)}
                      onCheckedChange={(checked) =>
                        setChosen((previous) =>
                          checked ? [...previous, row.id] : previous.filter((id) => id !== row.id)
                        )
                      }
                    />
                    {row.name || row.id}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={roleId}>{t("assignRole")}</Label>
                  <NativeSelect
                    id={roleId}
                    value={role}
                    disabled={admin.busy}
                    onChange={(event) => setRole(event.target.value as WorkspaceRole)}
                  >
                    {WORKSPACE_ROLES.map((option) => (
                      <NativeSelectOption key={option} value={option}>
                        {tMembers(`role.${option}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={termId}>{t("assignTerm")}</Label>
                  <SeatTermSelect
                    id={termId}
                    value={term}
                    onChange={setTerm}
                    disabled={admin.busy}
                  />
                </div>
              </div>
            </>
          ) : (
            <p>{t("assignEmpty")}</p>
          )
        ) : !error ? (
          <Skeleton className="h-16" />
        ) : null}
        <DialogFooter>
          <Button variant="outline" disabled={admin.busy} onClick={() => onClose(!!results)}>
            {results ? tMembers("inviteDialog.done") : common("cancel")}
          </Button>
          {!results ? (
            <Button disabled={!chosen.length || admin.busy} onClick={() => void assign()}>
              {t("assignConfirm")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
