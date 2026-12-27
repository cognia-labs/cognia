"use client"

// Default-model picker for the Built-in Agent Runtime settings page.
//
// Persists to `AppSettings.defaultModel` + `defaultProvider` rather than to a
// session row. Used as the body of the "Default model" card in the Defaults
// tab.
//
// That settings pair is dual-purpose, which this page has to know about. The
// composer writes an external agent's own model into it when a model is picked
// on a chat that has no row yet, stamped with the reserved provider marker (see
// `lib/ai/app-default-model.ts`). This card used to render that id verbatim as
// the SDK sidecar's default, which is how a page about the in-process Claude
// runtime came to show `commandcode/meta/muse-spark-1.3-contributor`: a model
// from an agent's vocabulary that no provider serves and that `resolveSendOptions`
// has always thrown away before the send. The trigger now shows what the sidecar
// will actually do (nothing is pinned) and the card says why, rather than hiding
// the row, because an unexplained empty default and a default the built-in lane
// is ignoring are two different situations for the user to act on.

import { useTranslations } from "next-intl"

import { ModelField } from "@/components/shared/model-field"
import { Button } from "@/components/ui/button"
import { externalAgentAppDefault } from "@/lib/ai/app-default-model"
import { useSettingsStore } from "@/stores/settings"

export function DefaultModelPicker() {
  const t = useTranslations("settings.agentRuntimeSection.defaults")
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const save = useSettingsStore((s) => s.save)

  // This card configures the built-in runtime: an agent-owned default is none
  // here, exactly as it is in `resolveSendOptions`. Any other pair is shown as
  // it is stored, with the field's own warning where this device lacks it.
  const agentOwned = externalAgentAppDefault({ defaultModel, defaultProvider })
  const clear = () => void save({ defaultModel: undefined, defaultProvider: undefined })

  return (
    <div className="flex flex-col gap-2">
      <ModelField
        label={t("modelLabel")}
        provider={agentOwned ? undefined : defaultProvider}
        model={agentOwned ? undefined : defaultModel}
        emptyLabel={t("modelUnset")}
        testId="default-model"
        onChange={(choice) =>
          choice
            ? void save({ defaultModel: choice.modelId, defaultProvider: choice.providerId })
            : clear()
        }
      />
      {agentOwned ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-muted-foreground text-xs" data-testid="default-model-agent-owned">
            {agentOwned.agentId
              ? t("modelAgentOwned", { agent: agentOwned.agentId })
              : t("modelAgentOwnedUnnamed")}
          </p>
          {/* A stale pair only this card can remove. */}
          <Button type="button" variant="ghost" size="sm" onClick={clear}>
            {t("modelClearAgentOwned")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
