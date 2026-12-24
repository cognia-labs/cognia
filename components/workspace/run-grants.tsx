"use client"

/**
 * Letting another member look at, or stop, one of this person's runs for up to
 * fifteen minutes. The owner offers it, the recipient accepts it from the
 * device they will use, and either of them ends it.
 */

import { useId, useState, type ReactNode } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { KeyRoundIcon } from "lucide-react"
import { toast } from "sonner"

import { ConsoleSection } from "@/components/surface/console-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useCollabContext } from "@/hooks/collab/use-collab-context"
import { useRunGrants } from "@/hooks/collab/use-member-resources"
import { useServerAnswer } from "@/hooks/collab/use-server-answer"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import {
  CollabError,
  RUN_GRANT_ACTIONS,
  type CollabGrantableRun,
  type CollabRunGrant,
  type OfferRunGrantInput,
  type RunGrantAction,
} from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const MINUTES = [5, 10, 15] as const
const PURPOSE_MAX = 160

export interface RunGrantsProps {
  orgId: string | null | undefined
  workspaceId: string
  /** Test seam. */
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

/** The first group of a run id: enough to tell one person's runs apart. */
const shortId = (runId: string) => runId.slice(0, 8)

export function RunGrants({ orgId, workspaceId, resolveContext }: RunGrantsProps) {
  const t = useTranslations("workspace.runGrants")
  const tMembers = useTranslations("workspace.members")
  const now = useNow({ updateInterval: 10_000 }).getTime()
  const context = useCollabContext(orgId, resolveContext)
  const { value, error, reload } = useRunGrants(context, workspaceId)
  const [busy, setBusy] = useState(false)
  const [offering, setOffering] = useState(false)

  const describe = (cause: unknown) => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return tMembers(key, values)
  }
  const run = async (write: (ready: CurrentCollabContext) => Promise<void>, done: string) => {
    if (!context) return
    setBusy(true)
    try {
      await write(context)
      toast.success(t(done))
      setOffering(false)
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: describe(cause) })
    } finally {
      setBusy(false)
      reload()
    }
  }

  // An older server, or one that runs nothing for this organization.
  if (!context || (error instanceof CollabError && [403, 404].includes(error.status))) return null
  if (!value && !error) return null
  const runs = value?.runs.filter((item) => item.workspaceId === workspaceId) ?? []
  const grants =
    value?.grants.filter((item) => item.workspaceId === workspaceId && item.notAfter > now) ?? []

  return (
    <ConsoleSection
      id="run-grants"
      pane="workspace-pane"
      idPrefix="workspace-section"
      icon={KeyRoundIcon}
      title={t("title")}
      meta={
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
          {t("refresh")}
        </Button>
      }
    >
      <div id="run-grants" className="flex flex-col gap-2 text-xs" data-testid="run-grants">
        <p className="text-muted-foreground">{t("description")}</p>
        {error ? (
          <p role="alert" className="text-destructive">
            {t("failed", { message: describe(error) })}
          </p>
        ) : null}
        {grants.length ? (
          <ul className="flex flex-col divide-y">
            {grants.map((grant) => (
              <GrantRow
                key={grant.grantId}
                grant={grant}
                minutes={Math.ceil((grant.notAfter - now) / 60_000)}
                busy={busy}
                onConfirm={(deviceId) =>
                  void run(
                    (ready) => ready.client.confirmRunGrant(ready.orgId, grant.grantId, deviceId),
                    "confirmed"
                  )
                }
                onEnd={() =>
                  void run((ready) => ready.client.endRunGrant(ready.orgId, grant.grantId), "ended")
                }
              />
            ))}
          </ul>
        ) : null}
        {!value ? null : runs.length === 0 ? (
          <p className="text-muted-foreground">{t("noRuns")}</p>
        ) : offering ? (
          <OfferForm
            context={context}
            workspaceId={workspaceId}
            runs={runs}
            busy={busy}
            onCancel={() => setOffering(false)}
            onOffer={(input) =>
              void run((ready) => ready.client.offerRunGrant(ready.orgId, input), "offered")
            }
          />
        ) : (
          <Button
            size="sm"
            variant="outline"
            className="h-8 self-start text-xs"
            onClick={() => setOffering(true)}
          >
            {t("offer")}
          </Button>
        )}
      </div>
    </ConsoleSection>
  )
}

/** The ids this app is paired under, by the Host that knows each. */
function useOwnDevices(): { deviceId: string; label: string }[] {
  const hosts = useRemoteHostStore((state) => state.hosts)
  const devices = new Map<string, string>()
  const own = loadCompanionConfig()
  if (own?.deviceId) devices.set(own.deviceId, own.hostName || own.baseUrl)
  for (const host of hosts) devices.set(host.config.deviceId, host.label)
  return [...devices].map(([deviceId, label]) => ({ deviceId, label }))
}

function GrantRow({
  grant,
  minutes,
  busy,
  onConfirm,
  onEnd,
}: {
  grant: CollabRunGrant
  minutes: number
  busy: boolean
  onConfirm: (deviceId: string) => void
  onEnd: () => void
}) {
  const t = useTranslations("workspace.runGrants")
  const incoming = grant.direction === "incoming"
  const name = grant.counterpartyName || grant.counterpartyId
  return (
    <li className="flex flex-col gap-1.5 py-2" data-testid={`run-grant-${grant.grantId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t(incoming ? "from" : "to", { name })}</span>
        <Badge variant={grant.confirmedAt ? "secondary" : "outline"}>
          {t(grant.confirmedAt ? "accepted" : "waiting")}
        </Badge>
        <span className="text-muted-foreground tabular-nums">{t("left", { minutes })}</span>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto h-7 text-xs text-destructive"
          disabled={busy}
          onClick={onEnd}
        >
          {t(incoming && !grant.confirmedAt ? "decline" : "end")}
        </Button>
      </div>
      <p className="break-words text-muted-foreground">
        {t("run", { id: shortId(grant.runId), host: grant.hostId })} ·{" "}
        {grant.actions.map((action) => t(`action.${ACTION_KEY[action]}`)).join(" · ")} ·{" "}
        {grant.purpose}
      </p>
      {incoming ? <DeviceChoice grant={grant} busy={busy} onConfirm={onConfirm} /> : null}
    </li>
  )
}

const ACTION_KEY: Record<RunGrantAction, "read" | "stop"> = {
  "private.content.read": "read",
  "private.run.stop": "stop",
}

function DeviceChoice({
  grant,
  busy,
  onConfirm,
}: {
  grant: CollabRunGrant
  busy: boolean
  onConfirm: (deviceId: string) => void
}) {
  const t = useTranslations("workspace.runGrants")
  const id = useId()
  const devices = useOwnDevices()
  const [picked, setPicked] = useState<string | null>(null)
  if (devices.length === 0) {
    return <p className="text-muted-foreground">{t("noDevice", { host: grant.hostId })}</p>
  }
  const deviceId = picked ?? grant.deviceId ?? (devices.length === 1 ? devices[0]!.deviceId : "")
  const known = devices.some((device) => device.deviceId === deviceId)
  const current = grant.confirmedAt !== null && deviceId === grant.deviceId
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Label htmlFor={id} className="text-xs">
        {t("device")}
      </Label>
      <NativeSelect
        id={id}
        size="sm"
        value={known ? deviceId : ""}
        disabled={busy}
        onChange={(event) => setPicked(event.target.value)}
      >
        <NativeSelectOption value="">{t("pickDevice")}</NativeSelectOption>
        {devices.map((device) => (
          <NativeSelectOption key={device.deviceId} value={device.deviceId}>
            {device.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Button
        size="sm"
        className="h-8 text-xs"
        disabled={busy || !known || current}
        onClick={() => onConfirm(deviceId)}
      >
        {t(grant.confirmedAt ? "move" : "accept")}
      </Button>
    </div>
  )
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      {children(id)}
    </div>
  )
}

function OfferForm({
  context,
  workspaceId,
  runs,
  busy,
  onOffer,
  onCancel,
}: {
  context: CurrentCollabContext
  workspaceId: string
  runs: CollabGrantableRun[]
  busy: boolean
  onOffer: (input: OfferRunGrantInput) => void
  onCancel: () => void
}) {
  const t = useTranslations("workspace.runGrants")
  const format = useFormatter()
  const actionsId = useId()
  const members = useServerAnswer(
    context,
    JSON.stringify(["members", workspaceId]),
    ["membership"],
    (current) => current.client.listWorkspaceMembers(current.orgId, workspaceId)
  )
  const [runId, setRunId] = useState(runs[0]!.runId)
  const [recipientId, setRecipientId] = useState("")
  const [actions, setActions] = useState<RunGrantAction[]>(["private.content.read"])
  const [minutes, setMinutes] = useState<number>(MINUTES[0])
  const [purpose, setPurpose] = useState("")
  // The run this offer is about, or nothing once it ended. Another run is only
  // ever offered because the person picked it, with a reason given for it.
  const run = runs.find((item) => item.runId === runId)
  const people = members.value?.filter(
    (member) => member.orgMember && member.userId !== context.userId
  )
  return (
    <form
      className="flex flex-col gap-2 rounded-md border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (!run) return
        onOffer({
          runId: run.runId,
          recipientId,
          actions,
          ttlSeconds: minutes * 60,
          purpose: purpose.trim(),
        })
      }}
    >
      <Field label={t("runLabel")}>
        {(id) => (
          <>
            <NativeSelect
              id={id}
              size="sm"
              value={run?.runId ?? ""}
              disabled={busy}
              aria-describedby={run ? undefined : `${id}-ended`}
              onChange={(event) => {
                setRunId(event.target.value)
                if (!run) setPurpose("")
              }}
            >
              {run ? null : (
                <NativeSelectOption value="" disabled>
                  {t("pickRun")}
                </NativeSelectOption>
              )}
              {runs.map((item) => (
                <NativeSelectOption key={item.runId} value={item.runId}>
                  {t("runStarted", {
                    id: shortId(item.runId),
                    host: item.hostId,
                    time: format.dateTime(new Date(item.startedAt), {
                      dateStyle: "short",
                      timeStyle: "short",
                    }),
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {run ? null : (
              <p id={`${id}-ended`} role="alert" className="text-destructive">
                {t("runEnded")}
              </p>
            )}
          </>
        )}
      </Field>
      <Field label={t("recipient")}>
        {(id) => (
          <NativeSelect
            id={id}
            size="sm"
            value={recipientId}
            disabled={busy || !people}
            onChange={(event) => setRecipientId(event.target.value)}
          >
            <NativeSelectOption value="">
              {people?.length === 0 ? t("nobody") : t("pickRecipient")}
            </NativeSelectOption>
            {people?.map((member) => (
              <NativeSelectOption key={member.userId} value={member.userId}>
                {member.displayName || member.userId}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="sr-only">{t("actions")}</legend>
        {RUN_GRANT_ACTIONS.map((action) => (
          <div key={action} className="flex items-center gap-1.5">
            <Checkbox
              id={`${actionsId}-${action}`}
              checked={actions.includes(action)}
              disabled={busy}
              onCheckedChange={(checked) =>
                setActions((held) =>
                  RUN_GRANT_ACTIONS.filter((item) =>
                    item === action ? checked === true : held.includes(item)
                  )
                )
              }
            />
            <Label htmlFor={`${actionsId}-${action}`} className="text-xs">
              {t(`action.${ACTION_KEY[action]}`)}
            </Label>
          </div>
        ))}
      </fieldset>
      <Field label={t("duration")}>
        {(id) => (
          <NativeSelect
            id={id}
            size="sm"
            value={minutes}
            disabled={busy}
            onChange={(event) => setMinutes(Number(event.target.value))}
          >
            {MINUTES.map((option) => (
              <NativeSelectOption key={option} value={option}>
                {t("minutes", { minutes: option })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t("purpose")}>
        {(id) => (
          <Input
            id={id}
            className="h-8 text-xs"
            value={purpose}
            maxLength={PURPOSE_MAX}
            disabled={busy}
            onChange={(event) => setPurpose(event.target.value)}
          />
        )}
      </Field>
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          className="h-8 text-xs"
          disabled={busy || !run || !recipientId || !actions.length || !purpose.trim()}
        >
          {t("send")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-8 text-xs"
          disabled={busy}
          onClick={onCancel}
        >
          {t("cancel")}
        </Button>
      </div>
    </form>
  )
}
