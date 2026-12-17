"use client"

/**
 * The listener `ctx.permissions.requestPermission()` never had.
 *
 * `lib/plugin/security/permission-requests.ts` implements a proper queue:
 * `requestPluginPermission` enqueues, stores the promise's resolver, and
 * returns the promise. `subscribePermissionRequests` and
 * `resolvePluginPermission` had ZERO callers outside that module's own test,
 * so nothing ever rendered a prompt and nothing ever called the resolver. A
 * plugin asking for an optional permission at runtime awaited a promise that
 * could not settle, and the call hung for the life of the session.
 *
 * This is not the same surface as `PluginConsentOverlay`. That one answers the
 * consent broker's tier-`"confirm"` interception of a call the plugin already
 * had permission to attempt, and it auto-rejects on a timeout. This one
 * answers a plugin explicitly asking to be GRANTED something, which has no
 * timeout and no "always" tier.
 *
 * Mounted at the app root next to the other plugin hosts: a plugin can ask
 * from any page, so a host that only exists on `/plugins` would reintroduce
 * the hang everywhere else.
 *
 * The prompt names the plugin by its manifest name and says what the
 * permission lets it do, in the user's language. It used to print the plugin
 * id and the bare permission key, which asks a user to grant something they
 * cannot read.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { KeyRoundIcon } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import { usePermissionDescription } from "@/hooks/plugins/use-permission-description"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import {
  resolvePluginPermission,
  subscribePermissionRequests,
  type PermissionRequestState,
} from "@/lib/plugin/security/permission-requests"

const EMPTY: PermissionRequestState = { current: null, queue: [] }

export function PluginPermissionRequestHost() {
  const t = useTranslations("plugins.permissionRequest")
  const [state, setState] = useState<PermissionRequestState>(EMPTY)
  const describePermission = usePermissionDescription()

  useEffect(() => subscribePermissionRequests(setState), [])

  const request = state.current
  const pluginName = usePluginDisplayName(request?.pluginId)
  if (!request) return null
  const description = describePermission(request.permission)

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        // Dismissing has to resolve, not just close: the plugin is awaiting
        // this promise, and leaving it pending is the exact hang this host
        // exists to end. Dismissal is a denial.
        if (!open) resolvePluginPermission(request.id, false)
      }}
    >
      <AlertDialogContent
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="plugin-permission-request"
      >
        <DecisionDialogHeader
          tone="warning"
          icon={<KeyRoundIcon />}
          badge={
            state.queue.length > 0 ? (
              <DecisionPill tone="warning" data-testid="plugin-permission-queued">
                {t("queued", { count: state.queue.length })}
              </DecisionPill>
            ) : null
          }
          meta={
            <>
              <DecisionPill mono>{request.permission}</DecisionPill>
              {pluginName !== request.pluginId ? (
                <DecisionPill mono>{request.pluginId}</DecisionPill>
              ) : null}
            </>
          }
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title", { plugin: pluginName })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("denyOnDismissHint")}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              {description !== request.permission ? (
                <DecisionKeyValueRow
                  label={t("permissionLabel")}
                  value={description}
                  mono={false}
                  valueTestId="plugin-permission-description"
                />
              ) : null}
              <DecisionKeyValueRow
                label={t("reasonLabel")}
                value={request.reason || t("noReason")}
                mono={false}
              />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          {/* A manifest-declared permission and one invented at runtime are
              very different asks, and the queue already distinguishes them. */}
          <p className="text-xs text-muted-foreground">
            {request.kind === "manifest" ? t("manifestHint") : t("apiHint")}
          </p>
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel
            className="text-destructive hover:text-destructive"
            onClick={() => resolvePluginPermission(request.id, false)}
          >
            {t("deny")}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={() => resolvePluginPermission(request.id, true)}
            data-testid="plugin-permission-allow"
          >
            {t("allow")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
