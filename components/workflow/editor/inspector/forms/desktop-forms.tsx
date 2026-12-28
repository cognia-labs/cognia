"use client"

/**
 * `action.desktop.*` steps. Their parameters are the desktop contract's own
 * objects, so they are edited as JSON; what each one needs from the steps
 * before it is written above the editor.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"

import { ComputerUseTargetPicker } from "@/components/chat/composer/computer-use-target-picker"
import { supportsAppSessions } from "@/lib/automation/app-sessions"
import { desktop } from "@/lib/automation/client"
import { computerUseTargetSchema } from "@/lib/automation/sandbox-target"
import { hasCapability } from "@/lib/platform/capabilities"
import { GenericJsonConfig } from "./flow-data-forms"
import type { ConfigProps } from "./form-support"

type DesktopStep = "listApps" | "getAppState" | "queryElements" | "expandElement" | "performAction"

/** False once this computer said it cannot work application windows. */
function useLocalAppSessions(): boolean {
  const [supported, setSupported] = useState(true)
  useEffect(() => {
    if (!hasCapability("uia-automation")) return
    let active = true
    desktop.capabilities().then(
      (caps) => active && setSupported(supportsAppSessions(caps)),
      () => {}
    )
    return () => {
      active = false
    }
  }, [])
  return supported
}

function DesktopStepConfig({ step, params, onChange }: ConfigProps & { step: DesktopStep }) {
  const t = useTranslations("workflows.forms.desktopAction")
  const target = computerUseTargetSchema.safeParse(params.target)
  const appSessions = useLocalAppSessions()
  const local = target.success && typeof target.data !== "object"
  return (
    <GenericJsonConfig
      params={params}
      onChange={onChange}
      renderHeader={(invalid) => (
        <>
          <p className="text-[11px] break-words text-muted-foreground">{t(`hint.${step}`)}</p>
          {target.success && (
            <ComputerUseTargetPicker
              workflow
              disabled={invalid}
              value={target.data}
              onChange={(next) => onChange({ ...params, target: next })}
            />
          )}
          {local && !appSessions && (
            <p
              role="status"
              className="rounded-md border border-wf-status-waiting/40 bg-wf-status-waiting/5 px-2.5 py-2 text-[11px] break-words text-foreground"
            >
              {t("unavailable")}
            </p>
          )}
        </>
      )}
    />
  )
}

export function DesktopListAppsConfig(props: ConfigProps) {
  return <DesktopStepConfig step="listApps" {...props} />
}

export function DesktopGetAppStateConfig(props: ConfigProps) {
  return <DesktopStepConfig step="getAppState" {...props} />
}

export function DesktopQueryElementsConfig(props: ConfigProps) {
  return <DesktopStepConfig step="queryElements" {...props} />
}

export function DesktopExpandElementConfig(props: ConfigProps) {
  return <DesktopStepConfig step="expandElement" {...props} />
}

export function DesktopPerformActionConfig(props: ConfigProps) {
  return <DesktopStepConfig step="performAction" {...props} />
}
