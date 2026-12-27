"use client"

/**
 * Asks before a persistent process starts (ADR-0277).
 *
 * The generic permission prompt names a permission. This one shows what is
 * going to run: the whole command, the folder, the ports and the variables the
 * program can read. That other devices can reach it is said apart from the
 * rest and changes the button, because it is asked at every start and a habit
 * of saying yes must not cover it.
 *
 * Mounted once at the app root. `requestProcessApproval` declines at once in a
 * window without it.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { GlobeIcon, KeyboardIcon, SquareTerminalIcon } from "lucide-react"

import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { useProcessLabel } from "@/hooks/plugins/use-persistent-processes"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import {
  answerProcessApproval,
  mountProcessApprovalHost,
  PROCESS_APPROVAL_TIMEOUT_MS,
  useProcessApprovalStore,
  type ProcessApprovalPort,
  type ProcessApprovalRequest,
} from "@/lib/plugin/persistent-processes/approval"

export function ProcessApprovalDialog() {
  const queue = useProcessApprovalStore((state) => state.queue)
  useEffect(() => mountProcessApprovalHost(), [])
  const request = queue[0]
  if (!request) return null
  return <Question key={request.id} request={request} waiting={queue.length - 1} />
}

function Question({ request, waiting }: { request: ProcessApprovalRequest; waiting: number }) {
  const t = useTranslations("plugins.persistentProcesses.approval")
  const plugin = usePluginDisplayName(request.pluginId)
  const process = useProcessLabel(request.pluginId, request.declarationId, request.label)
  const exposed = request.exposure === "network"

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) answerProcessApproval(request.id, false)
      }}
    >
      <AlertDialogContent
        className={DECISION_DIALOG_CONTENT_CLASS}
        data-testid="process-approval-dialog"
      >
        <DecisionDialogHeader
          tone={exposed ? "danger" : "warning"}
          icon={exposed ? <GlobeIcon /> : <SquareTerminalIcon />}
          meta={
            <>
              <Countdown />
              {waiting > 0 ? <DecisionPill>{t("more", { count: waiting })}</DecisionPill> : null}
            </>
          }
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold break-words">
            {t("title", { process })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed break-words">
            {t("description", { plugin })}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          {exposed ? (
            <DecisionCallout tone="danger" icon={<GlobeIcon />} data-testid="process-approval-network">
              <p>{t("exposed")}</p>
              {request.onlyExposure ? <p className="mt-1">{t("exposedOnly")}</p> : null}
            </DecisionCallout>
          ) : null}
          {request.opensInput ? (
            <DecisionCallout tone="warning" icon={<KeyboardIcon />} data-testid="process-approval-input">
              {t("opensInput", { plugin })}
            </DecisionCallout>
          ) : null}
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("fields.command")}
                value={<span className="whitespace-pre-wrap">{request.command}</span>}
                valueTestId="process-approval-command"
              />
              <DecisionKeyValueRow label={t("fields.directory")} value={request.directory} />
              {request.key ? (
                <DecisionKeyValueRow label={t("fields.key")} value={request.key} />
              ) : null}
              {request.ports.length > 0 ? (
                <DecisionKeyValueRow
                  label={t("fields.ports")}
                  value={
                    <ul>
                      {request.ports.map((port) => (
                        <li key={port.name}>
                          <PortText port={port} />
                        </li>
                      ))}
                    </ul>
                  }
                />
              ) : null}
              {request.passEnv.length > 0 ? (
                <DecisionKeyValueRow
                  label={t("fields.passEnv")}
                  value={request.passEnv.join(", ")}
                  tone="warning"
                />
              ) : null}
            </DecisionKeyValueList>
          </DecisionSurfaceBox>
          {request.remembers ? (
            <p className="text-xs text-muted-foreground">
              {t(request.scope === "app" ? "remembersApp" : "remembersWorkspace")}
            </p>
          ) : null}
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel>{t("dontStart")}</AlertDialogCancel>
          <AlertDialogAction
            variant={exposed ? "destructive" : "default"}
            onClick={() => answerProcessApproval(request.id, true)}
          >
            {t(exposed ? "startExposed" : "start")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function PortText({ port }: { port: ProcessApprovalPort }) {
  const t = useTranslations("plugins.persistentProcesses.approval")
  if (port.number === undefined) return t("portAny", { name: port.name })
  // As text: a port has no thousands separator.
  const values = { name: port.name, port: String(port.number) }
  return t(port.fixed ? "portFixed" : "portPreferred", values)
}

/** Mounted with its question, so it counts from when that is on screen. */
function Countdown() {
  const t = useTranslations("plugins.persistentProcesses.approval")
  const [seconds, setSeconds] = useState(PROCESS_APPROVAL_TIMEOUT_MS / 1000)
  useEffect(() => {
    const end = Date.now() + PROCESS_APPROVAL_TIMEOUT_MS
    const timer = setInterval(
      () => setSeconds(Math.max(0, Math.ceil((end - Date.now()) / 1000))),
      500
    )
    return () => clearInterval(timer)
  }, [])
  return <DecisionPill tone="warning">{t("declinesIn", { seconds })}</DecisionPill>
}
