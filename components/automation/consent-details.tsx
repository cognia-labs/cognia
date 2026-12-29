"use client"

/**
 * What an automation prompt asks for, the same on the desktop card and the
 * phone sheet: where it runs, what it does, to which control.
 *
 * The host describes desktop actions in `request.action` and never puts the
 * text to be entered in it. Calls without a description (a shell command, a
 * screenshot, an older host) show the fields every request has.
 */

import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import type { PendingConsent } from "@/hooks/automation/use-automation-consent"
import type { ConsentAction, ConsentRequestEvent } from "@/lib/automation/client"

type Translate = ReturnType<typeof useTranslations<"automation.consent">>

/** macOS, Windows and Linux name the same control differently. */
const ROLES = {
  button: ["button", "pushbutton", "splitbutton", "togglebutton", "disclosuretriangle"],
  checkbox: ["checkbox"],
  radio: ["radiobutton"],
  textField: ["textfield", "textarea", "searchfield", "edit", "entry"],
  comboBox: ["combobox", "popupbutton"],
  menu: ["menu", "menubar"],
  menuItem: ["menuitem", "menubaritem", "menubutton"],
  link: ["link", "hyperlink"],
  image: ["image", "icon"],
  text: ["statictext", "text", "label"],
  slider: ["slider", "incrementor", "spinner", "spinbutton"],
  tab: ["tab", "tabitem", "pagetab"],
  list: ["list", "listbox", "outline", "tree"],
  listItem: ["listitem", "row", "outlinerow", "treeitem", "dataitem"],
  table: ["table", "datagrid"],
  cell: ["cell", "tablecell"],
  window: ["window", "frame", "dialog", "sheet"],
  document: ["document", "webarea", "documentweb"],
  area: [
    "group",
    "pane",
    "panel",
    "scrollarea",
    "scrollpane",
    "splitgroup",
    "toolbar",
    "layoutarea",
  ],
} as const

type RoleKey = keyof typeof ROLES

const ROLE_KEYS = new Map<string, RoleKey>(
  (Object.keys(ROLES) as RoleKey[]).flatMap((key) => ROLES[key].map((name) => [name, key] as const))
)

/** An unknown role is shown as the platform calls it rather than guessed. */
function roleLabel(t: Translate, role: string | undefined): string {
  if (!role) return t("roles.control")
  const key = ROLE_KEYS.get(
    role
      .toLowerCase()
      .replace(/^ax/, "")
      .replace(/[\s_-]/g, "")
  )
  return key ? t(`roles.${key}`) : role
}

function verbLabel(t: Translate, action: ConsentAction): string {
  const count = action.textLength ?? 0
  switch (action.verb) {
    case "typeText":
      return t("verbs.typeText", { count })
    case "setValue":
      return t("verbs.setValue", { count })
    case "pressKey":
      // A plain character is text, so the host sends its length instead.
      if (action.keys) return t("verbs.pressKeys", { keys: action.keys })
      return action.textLength ? t("verbs.typeText", { count }) : t("verbs.pressKey")
    case "secondaryAction":
      return action.controlAction
        ? t("verbs.secondaryActionNamed", { action: action.controlAction })
        : t("verbs.secondaryAction")
    default:
      return t.has(`verbs.${action.verb}`) ? t(`verbs.${action.verb}`) : action.verb
  }
}

function targetLabel(t: Translate, target: NonNullable<ConsentAction["target"]>): string {
  const role = roleLabel(t, target.role)
  if (target.name) return t("details.named", { name: target.name, role })
  // The host leaves out a text field's name when it may be its content.
  return ROLES.textField.some((name) => target.role?.toLowerCase().endsWith(name))
    ? t("details.unnamedText", { role })
    : t("details.unnamed", { role })
}

/** A remembered approval holds for the application that was shown, and for no other. */
export function ConsentGrantLabel({ request }: { request: ConsentRequestEvent }) {
  const t = useTranslations("automation.consent.actions")
  const app = request.action?.app ?? request.processName
  return app ? t("allowForAppLabel", { app }) : t("allowForLabel")
}

export function ConsentDetails({
  request,
  place,
}: {
  request: ConsentRequestEvent
  /** Whether prompts come from this computer or from one it is connected to. */
  place: "here" | "host"
}) {
  const t = useTranslations("automation.consent")
  const { action } = request
  const commandLabel = t.has(`commands.${request.command}`)
    ? t(`commands.${request.command}` as Parameters<typeof t>[0])
    : request.command
  // The user sees this computer's own screen, and no other.
  const showPreview = place === "host" || request.remote === true
  const windowTitle = action?.windowTitle ?? request.windowTitle

  return (
    <div className="space-y-2.5">
      {showPreview &&
        (request.thumbnail ? (
          <figure className="space-y-1" data-testid="consent-preview">
            {/* eslint-disable-next-line @next/next/no-img-element -- base64 frame
                straight off the event; there is no URL for next/image to
                optimize, and it must never be uploaded anywhere. */}
            <img
              src={`data:image/png;base64,${request.thumbnail.bytes}`}
              width={request.thumbnail.width}
              height={request.thumbnail.height}
              alt={t("details.preview")}
              className="max-h-[40dvh] w-full rounded-lg bg-muted object-contain"
            />
            {request.thumbnail.redacted && (
              <figcaption className="text-[11px] text-warning-ink">
                {t("details.previewRedacted")}
              </figcaption>
            )}
          </figure>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="consent-preview-missing">
            {t("details.previewMissing")}
          </p>
        ))}

      <DecisionSurfaceBox>
        <DecisionKeyValueList>
          <DecisionKeyValueRow
            label={t("fields.action")}
            value={action ? verbLabel(t, action) : commandLabel}
            mono={false}
            valueTestId="consent-action"
          />
          {action?.target && (
            <DecisionKeyValueRow
              label={t("details.target")}
              value={
                <>
                  {targetLabel(t, action.target)}
                  {action.target.position && (
                    <span className="block text-muted-foreground">
                      {t("details.position", action.target.position)}
                    </span>
                  )}
                </>
              }
              mono={false}
              valueTestId="consent-target"
            />
          )}
          {action?.target?.within && (
            <DecisionKeyValueRow
              label={t("details.within")}
              value={action.target.within}
              mono={false}
            />
          )}
          {action?.point && (
            <DecisionKeyValueRow
              label={t("details.point")}
              value={t("details.pointValue", {
                x: Math.round(action.point.x),
                y: Math.round(action.point.y),
              })}
            />
          )}
          {action?.app && (
            <DecisionKeyValueRow label={t("details.app")} value={action.app} mono={false} />
          )}
          {windowTitle && (
            <DecisionKeyValueRow label={t("fields.window")} value={windowTitle} mono={false} />
          )}
          {request.processName && request.processName !== action?.app && (
            <DecisionKeyValueRow label={t("fields.process")} value={request.processName} />
          )}
          {request.pluginId && (
            <DecisionKeyValueRow label={t("fields.plugin")} value={request.pluginId} />
          )}
          <DecisionKeyValueRow
            label={t("details.runsOn")}
            value={t(`details.places.${request.remote ? "sandbox" : place}`)}
            mono={false}
            valueTestId="consent-place"
          />
        </DecisionKeyValueList>
      </DecisionSurfaceBox>

      {request.commandDetail && (
        <div className="space-y-1">
          <span className="text-[11px] font-medium text-muted-foreground">
            {t("fields.command")}
          </span>
          <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-(--terminal-surface) p-2.5 font-mono text-[11px] text-(--terminal-foreground)">
            {request.commandDetail}
          </pre>
        </div>
      )}
    </div>
  )
}

/**
 * Above the details while a prompt is held (`useDecisionHold`), here and in the
 * prompt for a plugin's permission. It belongs outside the row of decisions,
 * where no click for the previous one lands.
 */
export function ConsentHoldNotice({ onReview }: { onReview: () => void }) {
  const t = useTranslations("automation.consent.hold")
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-warning/10 px-3 py-2 text-xs"
      role="status"
      data-testid="consent-hold"
    >
      <span className="min-w-0 flex-1 basis-40 text-pretty">{t("message")}</span>
      <Button size="xs" variant="outline" onClick={onReview} data-testid="consent-review">
        {t("review")}
      </Button>
    </div>
  )
}

/** What became of the answer given on this device. */
export function ConsentAnswerState({ answer }: { answer: PendingConsent["answer"] }) {
  const t = useTranslations("automation.consent.answer")
  if (!answer) return null
  return answer.state === "sending" ? (
    <p className="text-xs text-muted-foreground" role="status">
      {t("sending")}
    </p>
  ) : (
    <div className="text-xs text-destructive" role="alert" data-testid="consent-answer-failed">
      <p>{t("failed")}</p>
      <p className="font-mono break-all">{answer.error}</p>
    </div>
  )
}
