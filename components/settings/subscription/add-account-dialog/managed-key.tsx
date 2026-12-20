"use client"

/**
 * Dialog for adding and editing managed-key subscription provider accounts.
 *
 * Collects API credentials, plan selection, usage-tracking fields, and optional
 * custom provider definitions, then discovers models and persists the account.
 */

import { Spinner } from "@/components/ui/spinner"
import { useEffect, useId, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { saveOpencodeZenKey } from "@/lib/subscription/opencode/discovery"
import {
  saveCustomSubscriptionProvider,
  type SubscriptionProviderDefinition,
} from "@/lib/subscription/core/provider-registry"

import type { ProviderModelDiscoveryEntry } from "@cognia/provider-types/provider"
import {
  discoverSubscriptionModels,
  getSubscriptionModel,
  SubscriptionModelDiscoveryError,
} from "@/lib/subscription/core/model-discovery"

import { uuidv7 } from "@/lib/subscription/core/uuidv7"
import { persistProviderAccount } from "@/lib/subscription/core/account-lifecycle"
import { NewAccountPresetSelector } from "../account-preset-selector"
import {
  assertSubscriptionOwner,
  isSubscriptionAccountChanged,
  renameAccount,
  replaceAccountCredential,
} from "@/lib/subscription/core/transport"
import { useSubscriptionWriteOwner } from "@/lib/subscription/core/hooks"
import {
  resolveSubscriptionPluginText,
  resolveSubscriptionProviderDescription,
  resolveSubscriptionProviderName,
  useSubscriptionDisplayLocale,
} from "@/lib/subscription/core/provider-i18n"
import { captureDatabaseScope, DatabaseScopeChangedError, getDb } from "@/lib/db/schema"
import {
  isDescriptorUsageDefinition,
  isSafeCredentialFieldPattern,
  isVolcengineUsageDefinition,
  volcengineUsageDestination,
  type SubscriptionCredentialFieldSpec,
} from "@cognia/plugin-contract/types/subscription/provider-definition"
import type {
  Account,
  AccountDetail,
  AccountSummary,
  UsageCredentials,
} from "@cognia/plugin-contract/types/subscription/index"

export interface ManagedKeyAccountDialogProps {
  definition?: SubscriptionProviderDefinition
  open: boolean
  onOpenChange: (next: boolean) => void
  onAdded?: (account: Account) => void
  onUpdated?: (account: AccountDetail) => void
  existingAccount?: AccountSummary
}

export function ManagedKeyAccountDialog({
  definition,
  open,
  onOpenChange,
  onAdded,
  onUpdated,
  existingAccount,
}: ManagedKeyAccountDialogProps) {
  const t = useTranslations("subscription.managedKey")
  const tCommandcode = useTranslations("subscription.commandcode")
  const formId = useId()
  const [name, setName] = useState("")
  const [protocol, setProtocol] = useState<"openai" | "anthropic">("openai")
  const [models, setModels] = useState("")
  const [createdDefinition, setCreatedDefinition] = useState<SubscriptionProviderDefinition | null>(
    null
  )
  const [plan, setPlan] = useState(existingAccount?.plan ?? definition?.plans?.[0]?.id ?? "")
  const provider = definition ?? createdDefinition
  const locale = useSubscriptionDisplayLocale()
  const providerDisplayName = provider
    ? resolveSubscriptionProviderName(provider, locale)
    : undefined
  const providerDisplayDescription = provider
    ? resolveSubscriptionProviderDescription(provider, locale)
    : undefined
  const isSubscriptionPlan = provider?.billingMode === "subscription"
  const selectedPlan = definition?.plans?.find((entry) => entry.id === plan)
  const tAccountList = useTranslations("subscription.common.accountList")
  const tCommon = useTranslations("subscription.common")
  const [presetId, setPresetId] = useState<string | null>(null)
  // The local account this dialog writes for, fixed when it opened.
  const owner = useSubscriptionWriteOwner(open)

  const [accessToken, setAccessToken] = useState("")
  const [extraValues, setExtraValues] = useState<Record<string, string>>(() => ({
    ...(existingAccount?.usageFields ?? {}),
  }))
  const [keepSavedUsageCredentials, setKeepSavedUsageCredentials] = useState(
    Boolean(existingAccount?.hasUsageCredentials)
  )
  const [baseUrl, setBaseUrl] = useState("")
  const [label, setLabel] = useState(existingAccount?.label ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const descriptorUsage = isDescriptorUsageDefinition(provider?.usage) ? provider.usage : null
  const volcengineUsage = isVolcengineUsageDefinition(provider?.usage) ? provider.usage : null
  const supportsEnterpriseSeat =
    volcengineUsage?.product === "agent-plan-team" ||
    volcengineUsage?.product === "coding-plan-team"
  const explicitExtraFields: readonly SubscriptionCredentialFieldSpec[] =
    provider?.credentials?.extra ?? []
  const legacyVolcengineFields: readonly SubscriptionCredentialFieldSpec[] =
    explicitExtraFields.length === 0 && volcengineUsage
      ? [
          {
            id: "accessKeyId",
            kind: "secret",
            scope: "usage",
            label: t("usageAccessKeyIdField"),
          },
          {
            id: "secretAccessKey",
            kind: "secret",
            scope: "usage",
            label: t("usageSecretAccessKeyField"),
          },
          ...(supportsEnterpriseSeat
            ? [
                {
                  id: "seatId",
                  kind: "text" as const,
                  scope: "usage" as const,
                  label: t("usageSeatIdField"),
                  placeholder: t("usageSeatIdPlaceholder"),
                },
              ]
            : []),
        ]
      : []
  const extraFields = explicitExtraFields.length > 0 ? explicitExtraFields : legacyVolcengineFields
  const hasSchemaExtraFields = explicitExtraFields.length > 0
  const hasAnyExtraSecretInput = extraFields.some(
    (field) => field.kind === "secret" && Boolean((extraValues[field.id] ?? "").trim())
  )
  const extraSectionTitle =
    resolveSubscriptionPluginText(
      provider?.pluginId,
      provider?.credentials?.titleKey,
      provider?.credentials?.title,
      locale
    ) ?? t("usageCredentialsTitle")
  const extraSectionHint =
    resolveSubscriptionPluginText(
      provider?.pluginId,
      provider?.credentials?.hintKey,
      provider?.credentials?.hint,
      locale
    ) ?? t("usageCredentialsHint")

  const [discoveredModels, setDiscoveredModels] = useState<Array<
    ProviderModelDiscoveryEntry & { knownFields?: string[] }
  > | null>(null)
  const [selectedModel, setSelectedModel] = useState("")
  const [modelStatus, setModelStatus] = useState<"declared" | "live">("declared")
  const [modelBusy, setModelBusy] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)
  const modelRequest = useRef<AbortController | null>(null)
  const modelInputs = JSON.stringify([
    open,
    accessToken,
    baseUrl,
    presetId,
    plan,
    existingAccount?.id,
  ])
  const [previousModelInputs, setPreviousModelInputs] = useState(modelInputs)
  const [previousModelProvider, setPreviousModelProvider] = useState(provider)
  if (previousModelInputs !== modelInputs || previousModelProvider !== provider) {
    setPreviousModelInputs(modelInputs)
    setPreviousModelProvider(provider)
    setDiscoveredModels(null)
    setSelectedModel("")
    setModelStatus("declared")
    setModelError(null)
    setModelBusy(false)
  }
  useEffect(
    () => () => {
      modelRequest.current?.abort()
    },
    [modelInputs, provider]
  )
  const modelOptions: Array<ProviderModelDiscoveryEntry & { knownFields?: string[] }> =
    discoveredModels ?? provider?.modelMetadata ?? provider?.models?.map((id) => ({ id })) ?? []
  const modelInfo = modelOptions.find((model) => model.id === selectedModel) ?? modelOptions[0]
  const modelFieldKnown = (field: string) =>
    !modelInfo?.knownFields || modelInfo.knownFields.includes(field)
  const loadModels = async (model?: string) => {
    if (!provider || !accessToken.trim()) return
    modelRequest.current?.abort()
    const controller = new AbortController()
    modelRequest.current = controller
    setModelBusy(true)
    setModelError(null)
    const input = {
      definition: provider,
      providerAccountId: existingAccount?.id,
      preview: {
        apiKey: accessToken,
        baseUrl: isSubscriptionPlan ? provider.baseUrl : baseUrl.trim() || selectedPlan?.baseUrl,
        presetId: isSubscriptionPlan ? null : presetId,
      },
      signal: controller.signal,
    }
    try {
      if (model) {
        const result = await getSubscriptionModel({ ...input, model })
        if (controller.signal.aborted) return
        if (!result.model) {
          setModelError(t("modelNotFound"))
          return
        }
        const detail = result.model
        setDiscoveredModels((current) =>
          (current ?? modelOptions).map((entry) => (entry.id === model ? detail : entry))
        )
      } else {
        const result = await discoverSubscriptionModels(input)
        if (controller.signal.aborted) return
        setDiscoveredModels(result.models)
        setModelStatus(result.freshness === "fresh" ? "live" : "declared")
      }
    } catch (error) {
      if (controller.signal.aborted) return
      setModelError(
        t(
          error instanceof SubscriptionModelDiscoveryError
            ? error.code === "invalidBaseUrl"
              ? "invalidBaseUrl"
              : error.code === "unavailable"
                ? "unavailable"
                : "modelCredentialsRequired"
            : "modelLoadFailed"
        )
      )
    } finally {
      if (!controller.signal.aborted) setModelBusy(false)
    }
  }

  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setName("")
      setProtocol("openai")
      setModels("")
      setCreatedDefinition(null)
      setPlan(existingAccount?.plan ?? definition?.plans?.[0]?.id ?? "")
      setPresetId(null)
      setAccessToken("")
      setExtraValues({ ...(existingAccount?.usageFields ?? {}) })
      setKeepSavedUsageCredentials(Boolean(existingAccount?.hasUsageCredentials))
      setBaseUrl("")
      setLabel(existingAccount?.label ?? "")
      setError(null)
      setBusy(false)
    }
  }

  /**
   * `replaceAccountCredential` carries the credential and nothing else, so the
   * Label field this dialog still renders has to be written through the rename
   * command. Without it an edit here looked accepted (the toast said so) and
   * was silently dropped.
   */
  const replaceCredentialAndLabel = async (
    account: AccountSummary,
    credential: Parameters<typeof replaceAccountCredential>[2],
    options?: {
      preserveUsageCredentials?: boolean
      preserveUsageSecretKeys?: string[]
    }
  ) => {
    const detail = await replaceAccountCredential(account.provider, account.id, credential, {
      owner,
      ...(options?.preserveUsageCredentials ? { preserveUsageCredentials: true } : {}),
      ...(options?.preserveUsageSecretKeys?.length
        ? { preserveUsageSecretKeys: options.preserveUsageSecretKeys }
        : {}),
    })
    const nextLabel = label.trim() || null
    if (nextLabel !== (account.label ?? null)) {
      await renameAccount(account.provider, account.id, nextLabel, { owner })
      return { ...detail, label: nextLabel ?? undefined }
    }
    return detail
  }

  const onSubmit = async () => {
    if (!accessToken.trim() || busy || provider?.available === false) return
    if (!provider && (!name.trim() || !baseUrl.trim() || !models.trim())) {
      setError(t("customRequired"))
      return
    }
    if (/\s/.test(accessToken.trim()) || /[\u0000-\u001f\u007f]/.test(accessToken)) {
      setError(t("invalidKey"))
      return
    }
    let usageCredentials: UsageCredentials | undefined
    const usageSecrets: Record<string, string> = {}
    const usageFields: Record<string, string> = {}
    const storedSecretKeys = existingAccount?.storedUsageSecretKeys ?? []
    const extraErrorKey = hasSchemaExtraFields
      ? "usageExtraCredentialsInvalid"
      : "usageCredentialsIncomplete"
    const clearingSavedUsage =
      Boolean(existingAccount?.hasUsageCredentials) &&
      !keepSavedUsageCredentials &&
      !hasAnyExtraSecretInput
    if (extraFields.length > 0 && !clearingSavedUsage) {
      const hasAnyExtraInput = extraFields.some((field) =>
        Boolean((extraValues[field.id] ?? "").trim())
      )
      for (const field of extraFields) {
        const raw = extraValues[field.id] ?? ""
        const trimmed = raw.trim()
        if (!trimmed) {
          const preservedSecret =
            field.kind === "secret" &&
            existingAccount?.hasUsageCredentials &&
            keepSavedUsageCredentials &&
            (storedSecretKeys.length > 0 ? storedSecretKeys.includes(field.id) : true)
          if (field.required && hasAnyExtraInput && !preservedSecret) {
            setError(t(extraErrorKey))
            return
          }
          continue
        }
        if (/[\u0000-\u001f\u007f]/.test(raw) || (field.kind === "secret" && /\s/.test(trimmed))) {
          setError(t(extraErrorKey))
          return
        }
        if (field.pattern) {
          if (!isSafeCredentialFieldPattern(field.pattern)) {
            setError(t(extraErrorKey))
            return
          }
          if (!new RegExp(field.pattern).test(trimmed)) {
            setError(t(extraErrorKey))
            return
          }
        }
        if (field.kind === "secret") {
          usageSecrets[field.id] = trimmed
        } else {
          usageFields[field.id] = trimmed
        }
      }

      if (volcengineUsage) {
        const ak = usageSecrets.accessKeyId ?? ""
        const sk = usageSecrets.secretAccessKey ?? ""
        const seatId = usageFields.seatId ?? ""
        const initialSeatId = (existingAccount?.usageFields?.seatId ?? "").trim()
        const seatChanged = seatId !== initialSeatId
        const hasSeatInput = supportsEnterpriseSeat && seatId.length > 0
        const hasSavedAk =
          Boolean(existingAccount?.hasUsageCredentials) &&
          keepSavedUsageCredentials &&
          (storedSecretKeys.length > 0 ? storedSecretKeys.includes("accessKeyId") : true)
        const hasSavedSk =
          Boolean(existingAccount?.hasUsageCredentials) &&
          keepSavedUsageCredentials &&
          (storedSecretKeys.length > 0 ? storedSecretKeys.includes("secretAccessKey") : true)
        const effectiveAk = Boolean(ak) || hasSavedAk
        const effectiveSk = Boolean(sk) || hasSavedSk
        const enteringNewPairOrSeat = Boolean(
          ak || sk || (hasSeatInput && (!hasSchemaExtraFields ? seatChanged || !hasSavedAk : true))
        )
        if (enteringNewPairOrSeat) {
          // Legacy fallback requires both AK and SK when modifying seatId because
          // UsageCredentials stores all three atomically; schema mode supports
          // partial rotation via preserveUsageSecretKeys.
          if (!hasSchemaExtraFields) {
            if (!ak || !sk) {
              setError(t("usageCredentialsIncomplete"))
              return
            }
            usageCredentials = {
              accessKeyId: ak,
              secretAccessKey: sk,
              ...(hasSeatInput ? { seatId } : {}),
            }
          } else if (!effectiveAk || !effectiveSk) {
            setError(t("usageCredentialsIncomplete"))
            return
          }
        }
      }
    }
    if (!isSubscriptionPlan && baseUrl.trim()) {
      try {
        const url = new URL(baseUrl.trim())
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.hash ||
          url.search
        ) {
          throw new Error("invalid endpoint")
        }
      } catch {
        setError(t("invalidBaseUrl"))
        return
      }
    }
    setBusy(true)
    setError(null)
    try {
      // Every write below belongs to the account this dialog opened under: a
      // custom provider definition goes into its settings, the key into its
      // vault.
      assertSubscriptionOwner({ owner })
      const database = captureDatabaseScope()
      const settingsScope = { db: getDb(), assertActive: database.assertActive }
      const target =
        provider ??
        (await saveCustomSubscriptionProvider(
          {
            name: name.trim(),
            baseUrl: baseUrl.trim(),
            protocol,
            models: [
              ...new Set(
                models
                  .split(/[,\n]/)
                  .map((model) => model.trim())
                  .filter(Boolean)
              ),
            ],
          },
          settingsScope
        ))
      if (!provider) setCreatedDefinition(target)
      const now = Date.now()
      const fields = {
        accessToken: accessToken.trim(),
        baseUrl:
          target.billingMode === "subscription" ? target.baseUrl : baseUrl.trim() || undefined,
        storedAtMs: now,
      }
      const credential =
        target.legacyCredentialKind === "opencode"
          ? {
              provider: "opencode-zen" as const,
              ...fields,
              plan: plan === "go" ? ("go" as const) : ("zen" as const),
            }
          : target.legacyCredentialKind === "commandcode"
            ? { provider: "commandcode" as const, ...fields }
            : {
                provider: "api-key" as const,
                providerId: target.id,
                ...fields,
                ...(usageCredentials ? { usageCredentials } : {}),
                ...(hasSchemaExtraFields && Object.keys(usageSecrets).length > 0
                  ? { usageSecrets }
                  : {}),
                ...(hasSchemaExtraFields && Object.keys(usageFields).length > 0
                  ? { usageFields }
                  : {}),
              }
      if (existingAccount) {
        const preserveKeys =
          hasSchemaExtraFields && keepSavedUsageCredentials
            ? storedSecretKeys.filter((key) => !(key in usageSecrets))
            : []
        const preserveUsage =
          !hasSchemaExtraFields &&
          Boolean(volcengineUsage && existingAccount.hasUsageCredentials) &&
          !usageCredentials &&
          keepSavedUsageCredentials
        const account = await replaceCredentialAndLabel(existingAccount, credential, {
          preserveUsageCredentials: preserveUsage,
          preserveUsageSecretKeys: preserveKeys,
        })
        onUpdated?.(account)
      } else {
        const draft =
          target.legacyCredentialKind === "opencode"
            ? await saveOpencodeZenKey(
                {
                  ...fields,
                  plan: plan === "go" ? "go" : "zen",
                  label: label.trim() || undefined,
                },
                { owner }
              )
            : {
                id: uuidv7(now),
                label: label.trim() || undefined,
                credential,
                createdAtMs: now,
                lastUsedAtMs: now,
              }
        const account = await persistProviderAccount(
          target.id,
          {
            ...draft,
            ...(!isSubscriptionPlan && presetId ? { presetId } : {}),
          },
          { owner }
        )
        onAdded?.(account)
      }
      toast.success(tAccountList(existingAccount ? "credentialsUpdated" : "accountAdded"))
      onOpenChange(false)
    } catch (e) {
      setError(
        isSubscriptionAccountChanged(e) || e instanceof DatabaseScopeChangedError
          ? tCommon("accountChanged")
          : t("saveFailed", { error: e instanceof Error ? e.message : String(e) })
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) {
          modelRequest.current?.abort()
          onOpenChange(next)
        }
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(existingAccount ? "updateTitle" : "title", {
              provider: providerDisplayName ?? t("customTitle"),
            })}
          </DialogTitle>
          <DialogDescription>
            {isSubscriptionPlan
              ? t("subscriptionDescription")
              : (providerDisplayDescription ?? t("description"))}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {provider?.legacyCredentialKind === "commandcode" && (
            <p className="text-xs text-muted-foreground">{tCommandcode("goUnsupported")}</p>
          )}
          {provider?.apiKeyUrl && (
            <a
              href={provider.apiKeyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-primary underline"
            >
              {t("getKey")}
            </a>
          )}
          {!definition && !createdDefinition && (
            <>
              <div className="space-y-1">
                <Label htmlFor={`${formId}-name`}>{t("name")}</Label>
                <Input
                  id={`${formId}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={busy}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${formId}-protocol`}>{t("protocol")}</Label>
                <NativeSelect
                  id={`${formId}-protocol`}
                  value={protocol}
                  onChange={(event) => setProtocol(event.target.value as "openai" | "anthropic")}
                  disabled={busy}
                >
                  <NativeSelectOption value="openai">{t("openaiProtocol")}</NativeSelectOption>
                  <NativeSelectOption value="anthropic">
                    {t("anthropicProtocol")}
                  </NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${formId}-models`}>{t("models")}</Label>
                <Input
                  id={`${formId}-models`}
                  value={models}
                  onChange={(event) => setModels(event.target.value)}
                  disabled={busy}
                />
              </div>
            </>
          )}
          {!!definition?.plans?.length && !isSubscriptionPlan && (
            <div className="space-y-1">
              <Label>{t("plan")}</Label>
              <RadioGroup value={plan} onValueChange={setPlan} disabled={busy}>
                {definition.plans.map((entry) => (
                  <div key={entry.id} className="flex items-center gap-2">
                    <RadioGroupItem id={`${formId}-${entry.id}`} value={entry.id} />
                    <Label htmlFor={`${formId}-${entry.id}`}>{entry.name}</Label>
                  </div>
                ))}
              </RadioGroup>
            </div>
          )}
          {!existingAccount && provider && !isSubscriptionPlan && (
            <NewAccountPresetSelector
              provider={provider.id}
              value={presetId}
              onChange={setPresetId}
              disabled={busy}
            />
          )}
          <div className="space-y-1">
            <Label htmlFor={`${formId}-token`}>
              {t(isSubscriptionPlan ? "subscriptionKeyField" : "accessTokenField")}
            </Label>
            <Input
              id={`${formId}-token`}
              type="password"
              disabled={busy}
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder={t("accessTokenPlaceholder")}
              autoFocus
              spellCheck={false}
            />
          </div>
          {isSubscriptionPlan && provider ? (
            <div className="space-y-2 rounded-md border p-3 text-xs">
              <p className="text-muted-foreground">{t("subscriptionKeyHint")}</p>
              <dl className="space-y-2">
                <div>
                  <dt className="text-muted-foreground">{t("inferenceDestination")}</dt>
                  <dd className="break-all font-mono">{provider.baseUrl}</dd>
                </div>
                {descriptorUsage && (
                  <div>
                    <dt className="text-muted-foreground">{t("usageDestination")}</dt>
                    <dd className="break-all font-mono">
                      {`${
                        descriptorUsage.request.useBaseUrlOrigin
                          ? new URL(descriptorUsage.baseUrl ?? provider.baseUrl!).origin
                          : (descriptorUsage.baseUrl ?? provider.baseUrl)?.replace(/\/$/, "")
                      }${descriptorUsage.request.path}`}
                    </dd>
                  </div>
                )}
                {volcengineUsage && (
                  <div>
                    <dt className="text-muted-foreground">{t("usageDestination")}</dt>
                    <dd className="break-all font-mono">
                      {volcengineUsageDestination(provider.baseUrl)}
                    </dd>
                  </div>
                )}
              </dl>
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor={`${formId}-base-url`}>
                {t(provider ? "baseUrlField" : "customBaseUrlField")}
              </Label>
              <Input
                id={`${formId}-base-url`}
                type="url"
                disabled={busy}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={selectedPlan?.baseUrl ?? provider?.baseUrl}
                spellCheck={false}
              />
              {/* An `AccountSummary` carries no credential, so the stored URL
                cannot be prefilled here. Say that the save overwrites it rather
                than letting a blank field quietly clear a custom endpoint. */}
              {existingAccount && (
                <p className="text-xs text-muted-foreground">{t("baseUrlReplaceHint")}</p>
              )}
            </div>
          )}
          {extraFields.length > 0 && (
            <div
              className="space-y-3 rounded-md border p-3"
              data-testid="usage-credentials-section"
            >
              <div className="space-y-1">
                <p className="text-xs font-medium">{extraSectionTitle}</p>
                <p className="text-xs text-muted-foreground">{extraSectionHint}</p>
                {existingAccount?.hasUsageCredentials ? (
                  <div className="flex items-start gap-2 pt-1">
                    <Checkbox
                      id={`${formId}-keep-usage-creds`}
                      checked={keepSavedUsageCredentials}
                      onCheckedChange={(checked) => {
                        const next = checked === true
                        setKeepSavedUsageCredentials(next)
                        if (!next) {
                          setExtraValues({})
                        } else if (existingAccount?.usageFields) {
                          setExtraValues({ ...existingAccount.usageFields })
                        }
                      }}
                      disabled={busy || (!hasSchemaExtraFields && hasAnyExtraSecretInput)}
                    />
                    <div className="space-y-0.5">
                      <Label htmlFor={`${formId}-keep-usage-creds`} className="text-xs font-normal">
                        {t("keepUsageCredentials")}
                      </Label>
                      <p className="text-[11px] text-muted-foreground">
                        {t(
                          hasSchemaExtraFields
                            ? "keepUsageCredentialsGenericHint"
                            : "keepUsageCredentialsHint"
                        )}
                      </p>
                    </div>
                  </div>
                ) : existingAccount ? (
                  <p className="text-xs text-muted-foreground">
                    {t("usageCredentialsReplaceHint")}
                  </p>
                ) : null}
              </div>
              {extraFields.map((field) => {
                const fieldLabel =
                  resolveSubscriptionPluginText(
                    provider?.pluginId,
                    field.labelKey,
                    field.label,
                    locale
                  ) ?? field.id
                const fieldPlaceholder = resolveSubscriptionPluginText(
                  provider?.pluginId,
                  field.placeholderKey,
                  field.placeholder,
                  locale
                )
                const fieldHelp = resolveSubscriptionPluginText(
                  provider?.pluginId,
                  field.helpKey,
                  field.help,
                  locale
                )
                const fieldValue = extraValues[field.id] ?? ""
                const inputId = `${formId}-extra-${field.id}`
                return (
                  <div key={field.id} className="space-y-1">
                    <Label htmlFor={inputId}>{fieldLabel}</Label>
                    {field.kind === "select" && field.options ? (
                      <NativeSelect
                        id={inputId}
                        value={fieldValue}
                        disabled={busy}
                        onChange={(e) =>
                          setExtraValues((prev) => ({ ...prev, [field.id]: e.target.value }))
                        }
                      >
                        <NativeSelectOption value="">{fieldPlaceholder ?? "—"}</NativeSelectOption>
                        {field.options.map((option) => (
                          <NativeSelectOption key={option.value} value={option.value}>
                            {resolveSubscriptionPluginText(
                              provider?.pluginId,
                              option.labelKey,
                              option.label,
                              locale
                            ) ?? option.value}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    ) : (
                      <Input
                        id={inputId}
                        type={field.kind === "secret" ? "password" : "text"}
                        disabled={busy}
                        value={fieldValue}
                        placeholder={fieldPlaceholder}
                        onChange={(e) =>
                          setExtraValues((prev) => ({ ...prev, [field.id]: e.target.value }))
                        }
                        spellCheck={false}
                      />
                    )}
                    {fieldHelp && <p className="text-[11px] text-muted-foreground">{fieldHelp}</p>}
                  </div>
                )
              })}
            </div>
          )}
          {provider && modelOptions.length > 0 && (
            <div className="space-y-2 rounded-md border p-3">
              <Label htmlFor={`${formId}-model-info`}>{t("availableModels")}</Label>
              <NativeSelect
                id={`${formId}-model-info`}
                value={modelInfo?.id ?? ""}
                onChange={(event) => setSelectedModel(event.target.value)}
                disabled={modelBusy}
              >
                {modelOptions.map((model) => (
                  <NativeSelectOption key={model.id} value={model.id}>
                    {model.name ?? model.id}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <p className="text-xs text-muted-foreground">
                {t(modelStatus === "live" ? "modelsLive" : "modelsDeclared")}
              </p>
              {modelInfo && (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <dt>{t("modelId")}</dt>
                  <dd className="break-all">{modelInfo.id}</dd>
                  {modelInfo.contextLength !== undefined &&
                    modelInfo.contextLength > 0 &&
                    modelFieldKnown("contextLength") && (
                      <>
                        <dt>{t("modelContext")}</dt>
                        <dd>{modelInfo.contextLength.toLocaleString()}</dd>
                      </>
                    )}
                  {modelInfo.maxInputTokens !== undefined &&
                    modelInfo.maxInputTokens > 0 &&
                    modelFieldKnown("maxInputTokens") && (
                      <>
                        <dt>{t("modelInput")}</dt>
                        <dd>{modelInfo.maxInputTokens.toLocaleString()}</dd>
                      </>
                    )}
                  {modelInfo.maxOutputTokens !== undefined &&
                    modelInfo.maxOutputTokens > 0 &&
                    modelFieldKnown("maxOutputTokens") && (
                      <>
                        <dt>{t("modelOutput")}</dt>
                        <dd>{modelInfo.maxOutputTokens.toLocaleString()}</dd>
                      </>
                    )}
                  {modelInfo.pricing?.promptPer1M !== undefined && modelFieldKnown("pricing") && (
                    <>
                      <dt>
                        {t("modelInputPrice", { currency: modelInfo.pricing.currency ?? "USD" })}
                      </dt>
                      <dd>{modelInfo.pricing.promptPer1M.toLocaleString()}</dd>
                    </>
                  )}
                  {modelInfo.pricing?.completionPer1M !== undefined &&
                    modelFieldKnown("pricing") && (
                      <>
                        <dt>
                          {t("modelOutputPrice", { currency: modelInfo.pricing.currency ?? "USD" })}
                        </dt>
                        <dd>{modelInfo.pricing.completionPer1M.toLocaleString()}</dd>
                      </>
                    )}
                  {(
                    [
                      "supportsTools",
                      "supportsVision",
                      "supportsAudio",
                      "supportsVideo",
                      "supportsStreaming",
                      "supportsReasoning",
                      "supportsImageGeneration",
                      "supportsEmbedding",
                      "supportsStructuredOutput",
                    ] as const
                  ).map(
                    (capability) =>
                      modelInfo[capability] !== undefined &&
                      modelFieldKnown(capability) && (
                        <div className="contents" key={capability}>
                          <dt>{t(capability)}</dt>
                          <dd>{t(modelInfo[capability] ? "supported" : "unsupported")}</dd>
                        </div>
                      )
                  )}
                </dl>
              )}
              <div className="flex flex-wrap gap-2">
                {provider.modelApi?.list && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      !accessToken.trim() || busy || modelBusy || provider.available === false
                    }
                    onClick={() => void loadModels()}
                  >
                    {modelBusy && <Spinner className="mr-1 size-3 " />}
                    {t("fetchModels")}
                  </Button>
                )}
                {provider.modelApi?.retrieve && modelInfo && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      !accessToken.trim() || busy || modelBusy || provider.available === false
                    }
                    onClick={() => void loadModels(modelInfo.id)}
                  >
                    {t("fetchModelInfo")}
                  </Button>
                )}
              </div>
              {modelError && (
                <p role="alert" className="text-xs text-destructive">
                  {modelError}
                </p>
              )}
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor={`${formId}-label`}>{t("labelField")}</Label>
            <Input
              id={`${formId}-label`}
              disabled={busy}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={
                selectedPlan ? `${providerDisplayName} ${selectedPlan.name}` : providerDisplayName
              }
            />
          </div>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              modelRequest.current?.abort()
              onOpenChange(false)
            }}
            disabled={busy}
          >
            {t("cancel")}
          </Button>
          <Button
            onClick={() => void onSubmit()}
            disabled={!accessToken.trim() || busy || provider?.available === false}
          >
            {busy && <Spinner className="mr-2 size-4 " />}
            {t("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
