"use client"

/**
 * What members left behind when they were paused or removed: private storage
 * kept for a while and team services that stopped. A service starts again
 * under whoever takes it over; nothing private moves with it.
 */

import { useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { MorePages, StaleAnswer } from "@/components/workspace/server-list-notes"
import { useDepartures, useServiceCandidates } from "@/hooks/collab/use-member-resources"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import { CollabError, type CollabTeamService } from "@/lib/collab/client"
import { personLabels } from "@/lib/collab/person-labels"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

const DAY_MS = 86_400_000

export function DeparturesPanel({ context, now }: { context: CurrentCollabContext; now: number }) {
  const t = useTranslations("organization.people.departures")
  const tMembers = useTranslations("workspace.members")
  const format = useFormatter()
  const headingId = useId()
  const [assigning, setAssigning] = useState<string | null>(null)
  const list = useDepartures(context)
  const { pages, error, reload } = list
  // A server from before this has nothing to say about it.
  if (error instanceof CollabError && error.status === 404) return null
  if (error && !pages) {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(error))
    return (
      <p role="alert" className="text-xs text-destructive" data-testid="departures-error">
        {t("failed", { message: tMembers(key, values) })}{" "}
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
          {t("retry")}
        </Button>
      </p>
    )
  }
  if (!pages) return null
  const storage = pages.flatMap((page) => page.sealedStorage).filter((item) => item.keptUntil > now)
  const services = pages.flatMap((page) => page.pausedServices)
  const { sealedStorageTotal, pausedServicesTotal } = pages.at(-1)!
  if (!storage.length && !services.length && !list.hasMore && !error) return null
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-md border p-3 text-xs"
      data-testid="departures"
    >
      <h3 id={headingId} className="text-sm font-medium">
        {t("title")}
      </h3>
      <StaleAnswer answer={list} data-testid="departures-error" />
      {services.length ? (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground">{t("servicesHint")}</p>
          <ul className="flex flex-col divide-y">
            {services.map((service) => (
              <li
                key={service.serviceId}
                className="flex flex-col gap-1.5 py-2"
                data-testid={`departed-service-${service.serviceId}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 break-words">
                    <span className="font-medium">{service.serviceId}</span>{" "}
                    {t("service", {
                      kind: t(`kind.${service.entryKind}`),
                      workspace: service.workspaceName || service.workspaceId,
                      name: service.responsibleName || service.responsibleUserId,
                      budget: format.number(service.budgetCentsMonthly / 100, {
                        style: "currency",
                        currency: "USD",
                      }),
                    })}
                  </p>
                  {assigning === service.serviceId ? null : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => setAssigning(service.serviceId)}
                    >
                      {t("assign")}
                    </Button>
                  )}
                </div>
                {assigning === service.serviceId ? (
                  <HandoverForm
                    context={context}
                    service={service}
                    onClose={() => setAssigning(null)}
                    onSettled={reload}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {storage.length ? (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground">{t("storageHint")}</p>
          <ul className="flex flex-col divide-y">
            {storage.map((item) => (
              <li
                key={`${item.userId}-${item.sealedAt}`}
                className="flex flex-wrap justify-between gap-2 py-2"
              >
                <span className="font-medium" title={item.userId}>
                  {item.displayName || item.userId}
                </span>
                <span className="text-muted-foreground">
                  {t("kept", {
                    date: format.dateTime(new Date(item.keptUntil), { dateStyle: "medium" }),
                    days: Math.ceil((item.keptUntil - now) / DAY_MS),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <MorePages
        list={list}
        hint={[
          services.length < pausedServicesTotal
            ? t("servicesMore", { shown: services.length, total: pausedServicesTotal })
            : null,
          storage.length < sealedStorageTotal
            ? t("storageMore", { shown: storage.length, total: sealedStorageTotal })
            : null,
        ]
          .filter((line) => line !== null)
          .join(" ")}
      />
    </section>
  )
}

function HandoverForm({
  context,
  service,
  onClose,
  onSettled,
}: {
  context: CurrentCollabContext
  service: CollabTeamService
  onClose: () => void
  onSettled: () => void
}) {
  const t = useTranslations("organization.people.departures")
  const tMembers = useTranslations("workspace.members")
  const [to, setTo] = useState("")
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const candidates = useServiceCandidates(context, service.serviceId)
  const describe = (cause: unknown) => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return tMembers(key, values)
  }
  const people = candidates.pages?.flatMap((page) => page.people)
  const labels = personLabels(people ?? [])
  // Whoever was picked may have lost the right to run it since.
  const chosen = people?.some((person) => person.userId === to) ? to : ""
  const submit = async () => {
    setBusy(true)
    try {
      await context.client.handOverTeamService(context.orgId, service.serviceId, {
        responsibleUserId: chosen,
        revision: service.revision,
        reason: reason.trim(),
      })
      toast.success(t("assigned"))
      onClose()
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: describe(cause) })
    } finally {
      setBusy(false)
      onSettled()
    }
  }
  if (candidates.error && !people) {
    return (
      <p role="alert" className="text-destructive">
        {t("candidatesFailed", { message: describe(candidates.error) })}{" "}
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={candidates.reload}>
          {t("retry")}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onClose}>
          {t("cancel")}
        </Button>
      </p>
    )
  }
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <NativeSelect
        size="sm"
        aria-label={t("newPerson")}
        value={chosen}
        disabled={busy || !people}
        onChange={(event) => setTo(event.target.value)}
      >
        <NativeSelectOption value="">
          {people?.length === 0 ? t("nobody") : t("newPerson")}
        </NativeSelectOption>
        {people?.map((person) => (
          <NativeSelectOption key={person.userId} value={person.userId}>
            {labels.get(person.userId)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <MorePages list={candidates} hint={t("candidatesMore")} />
      <Input
        className="h-8 min-w-40 flex-1 text-xs"
        value={reason}
        disabled={busy}
        onChange={(event) => setReason(event.target.value)}
        placeholder={t("reason")}
        aria-label={t("reason")}
      />
      <Button
        type="submit"
        size="sm"
        className="h-8 text-xs"
        disabled={busy || !chosen || !reason.trim()}
      >
        {t("confirm")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-8 text-xs"
        disabled={busy}
        onClick={onClose}
      >
        {t("cancel")}
      </Button>
    </form>
  )
}
