"use client"

/**
 * Mobile Providers (BYOK) page — enter your own model-provider API key so the
 * standalone (BYOK) mobile app can run chat / search / documents in-webview
 * without a paired desktop. The key is stored device-local in the settings
 * store (Dexie) via `setProviderConfig`; it is deliberately NOT synced to other
 * devices (a phone's BYOK key is its own).
 *
 * Streaming works best with the official providers (Anthropic / OpenAI /
 * Google), which allow browser-origin requests — see `lib/runtime/streaming-fetch`.
 *
 * A paired phone also sees its Host's model aliases here, with the models in
 * them this phone has no key for.
 *
 * Namespace is `mobile.providers`.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { selectionFeedback } from "@/lib/capacitor/haptics"

import { MeSection } from "@/components/mobile/me/me-section"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { ModelAliasList } from "@/components/settings/provider/routing/model-alias-list"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  BROWSER_STREAMING_PROVIDER_IDS,
  streamsDirectFromBrowser,
} from "@/lib/runtime/streaming-fetch"
import { saveBuiltInProviderKey } from "@/lib/onboarding/connect-provider"
import { PROVIDERS, type UserProviderSettings } from "@cognia/provider-types/provider"
import { useAliasesFollowHost } from "@/hooks/ai/use-aliases-follow-host"
import { useSettingsStore } from "@/stores/settings"
import { useSensitiveScreen } from "@/hooks/use-sensitive-screen"

// Official providers that allow browser-origin streaming go first; the rest of
// the API-key cloud providers follow. Local engines are excluded (no key flow).
// The list itself lives next to the transport that depends on it.
function listKeyedProviders() {
  const cloud = Object.values(PROVIDERS).filter((p) => p.apiKeyRequired && p.category !== "local")
  const recommended = BROWSER_STREAMING_PROVIDER_IDS.map((id) =>
    cloud.find((p) => p.id === id)
  ).filter((p): p is (typeof cloud)[number] => Boolean(p))
  const rest = cloud
    .filter((p) => !streamsDirectFromBrowser(p.id))
    .sort((a, b) => a.name.localeCompare(b.name))
  return [...recommended, ...rest]
}

export default function MobileProvidersPage() {
  const t = useTranslations("mobile.providers")
  const tRouting = useTranslations("providers.routingView")
  const followsHost = useAliasesFollowHost()
  // A provider key is typed here: no screenshots, covered in the app switcher.
  useSensitiveScreen()

  const settings = useSettingsStore((s) => s.settings)
  const options = useMemo(() => listKeyedProviders(), [])
  const [chosenId, setChosenId] = useState<string>()

  // The default can name something this page does not offer: a custom provider,
  // an external agent, or a provider only another device has.
  const providerId =
    chosenId ??
    options.find((p) => p.id === settings?.defaultProvider)?.id ??
    BROWSER_STREAMING_PROVIDER_IDS[0]

  return (
    <SubPageShell
      title={t("title")}
      backAria={t("backAria")}
      testid="mobile-providers-page"
      settingsPanel
    >
      <div className="flex flex-col gap-4">
        <MeSection
          title={t("sectionTitle")}
          description={t("sectionDescription")}
          withSeparators
          testid="me-section-providers"
        >
          <Item size="sm">
            <ItemContent>
              <ItemTitle className="text-xs">{t("provider")}</ItemTitle>
              <ItemDescription className="text-[11px]">{t("providerHelp")}</ItemDescription>
              <Select value={providerId} onValueChange={setChosenId}>
                <SelectTrigger
                  data-testid="byok-provider"
                  aria-label={t("provider")}
                  className="mt-1"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                      {streamsDirectFromBrowser(p.id) ? ` · ${t("streamingBadge")}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </ItemContent>
          </Item>

          {/* The fields start from the stored row, so they wait for it: a form
              opened earlier would save its empty key over the stored one. */}
          {settings ? (
            <ProviderKeyForm
              key={providerId}
              providerId={providerId}
              stored={settings.providerSettings?.[providerId]}
              keepDefault={followsHost}
            />
          ) : null}
        </MeSection>
        {followsHost ? (
          <MeSection title={tRouting("aliasesTitle")} testid="me-section-aliases">
            <div className="p-3">
              <ModelAliasList />
            </div>
          </MeSection>
        ) : null}
      </div>
    </SubPageShell>
  )
}

function ProviderKeyForm({
  providerId,
  stored,
  keepDefault,
}: {
  providerId: string
  stored: UserProviderSettings | undefined
  /** The app default is a paired Host's and does not move to the key saved here. */
  keepDefault: boolean
}) {
  const t = useTranslations("mobile.providers")
  const setProviderConfig = useSettingsStore((s) => s.setProviderConfig)
  const setDefaultProvider = useSettingsStore((s) => s.setDefaultProvider)

  const [apiKey, setApiKey] = useState<string>(stored?.apiKey ?? "")
  const [baseURL, setBaseURL] = useState<string>(stored?.baseURL ?? "")
  const [saved, setSaved] = useState(false)

  const onSave = async () => {
    try {
      const result = await saveBuiltInProviderKey({
        draft: { providerId, apiKey, baseURL, requiresCredential: true, requiresBaseUrl: true },
        stored,
        // What cannot run yet is kept, without becoming the default.
        keepIncomplete: true,
        setProviderConfig,
        ...(keepDefault ? {} : { setDefaultProvider }),
      })
      setSaved(true)
      void selectionFeedback()
      if (result.ok) toast.success(t("saveSuccess"))
      else toast.warning(t("savedNotReady"))
    } catch (err) {
      toast.error(t("saveFailed", { message: err instanceof Error ? err.message : "" }))
    }
  }

  return (
    <>
      <Item size="sm">
        <ItemContent>
          <Label htmlFor="byok-api-key" className="text-xs">
            {t("apiKey")}
          </Label>
          <ItemDescription className="text-[11px]">{t("apiKeyHelp")}</ItemDescription>
          <Input
            id="byok-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            placeholder={t("apiKeyPlaceholder")}
            onChange={(e) => {
              setApiKey(e.target.value)
              setSaved(false)
            }}
            data-testid="byok-api-key"
            className="mt-1"
          />
        </ItemContent>
      </Item>

      <Item size="sm">
        <ItemContent>
          <Label htmlFor="byok-base-url" className="text-xs">
            {t("baseUrl")}
          </Label>
          <ItemDescription className="text-[11px]">
            {streamsDirectFromBrowser(providerId)
              ? t("baseUrlHelpOfficial")
              : t("baseUrlHelpCustom")}
          </ItemDescription>
          <Input
            id="byok-base-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            value={baseURL}
            placeholder={t("baseUrlPlaceholder")}
            onChange={(e) => {
              setBaseURL(e.target.value)
              setSaved(false)
            }}
            data-testid="byok-base-url"
            className="mt-1"
          />
        </ItemContent>
      </Item>

      <div className="px-4 py-3">
        <Button
          onClick={() => void onSave()}
          // Two empty fields still have something to save: they clear what is stored.
          disabled={!apiKey.trim() && !baseURL.trim() && !stored?.apiKey && !stored?.baseURL}
          data-testid="byok-save"
          className="w-full"
        >
          {saved ? t("savedCta") : t("saveCta")}
        </Button>
      </div>
    </>
  )
}
