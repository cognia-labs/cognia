"use client"

/**
 * Where an environment's work runs, what its container is, and what the next
 * run would do with both (ADR-0281 §8).
 *
 * One radio list replaces the opt-in switch, the target select and the two
 * switches that could contradict it. Every result on this page is the Host's
 * answer (`use-environment-forecast.ts`), also for the choices that are not
 * selected. Nothing here works out where a run goes.
 */

import { useId } from "react"
import { useTranslations } from "next-intl"
import {
  BanIcon,
  BoxIcon,
  ChevronRightIcon,
  CloudIcon,
  MonitorIcon,
  TriangleAlertIcon,
} from "lucide-react"

import {
  useRunPlaceText,
  whereOf,
  type RunHostName,
} from "@/components/project-environment/run-place-text"
import { FactList, FactRow } from "@/components/surface/fact-list"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { EnvironmentForecastState } from "@/hooks/sandbox/use-environment-forecast"
import { isDevcontainerPath } from "@/lib/project-environment/environment-declaration"
import { FOLLOWS_HOST, isolationRequired } from "@/lib/project-environment/runtime-selection"
import {
  devcontainerPaths,
  type DeclarationReadResult,
  type DriverStatus,
} from "@/lib/project-environment/environment-client"
import { NOTICE_KEYS, outcomeMessageValues } from "@/lib/sandbox/environment-outcome-message"
import type { EnvironmentForecast, RunForecast } from "@/lib/sandbox/run-forecast"
import { sandboxDrivers } from "@/lib/sandbox/sandbox-target"
import { cn } from "@/lib/utils"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type {
  ProjectEnvironment,
  ProjectRuntimeSelection,
  RunTarget,
} from "@cognia/plugin-contract/types/project-environment"
import {
  ISOLATION_TIERS,
  type IsolationTier,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"

const PLACES = ["follow", "auto", "local", "provider", "process"] as const
type Place = (typeof PLACES)[number]

/** The select value for "nothing chosen"; no id has an underscore first. */
const DEFAULT = "__default__"

export interface ProjectEnvironmentPlaceProps {
  environment: Pick<ProjectEnvironment, "runtime" | "policy" | "isEnabled">
  onChange(runtime: ProjectRuntimeSelection): void
  host: RunHostName
  forecast: EnvironmentForecastState
  catalog?: EnvironmentCatalogView
  /** What the Host found in the checkout; absent while that is not known. */
  declarations?: DeclarationReadResult
  driver?: DriverStatus
  disabled?: boolean
}

export function ProjectEnvironmentPlace({
  environment,
  onChange,
  host,
  forecast: { forecast, loading, error },
  catalog,
  declarations,
  driver,
  disabled,
}: ProjectEnvironmentPlaceProps) {
  const t = useTranslations("projectEnvironment.runtime")
  const tCard = useTranslations("projectEnvironment.card")
  const ids = useId()
  const text = useRunPlaceText(host)
  const runtime = environment.runtime ?? FOLLOWS_HOST
  const { target, source } = runtime

  const update = (patch: Partial<ProjectRuntimeSelection>) =>
    // A cleared choice is absent, not `undefined`: that is what the Host stores.
    onChange(
      Object.fromEntries(
        Object.entries({ ...runtime, ...patch }).filter(([, value]) => value !== undefined)
      ) as unknown as ProjectRuntimeSelection
    )

  const drivers = driver ? sandboxDrivers(driver) : []
  const providers = drivers.filter((candidate) => candidate.remote)
  const usual = providers.find((candidate) => candidate.isDefault) ?? providers[0]
  const provider =
    target.kind === "provider"
      ? providers.find((candidate) => candidate.id === target.providerId)
      : usual
  const providerId = target.kind === "provider" ? target.providerId : usual?.id

  const targetOf = (place: Place): RunTarget | undefined =>
    place !== "provider"
      ? { kind: place }
      : providerId === undefined
        ? undefined
        : { kind: "provider", providerId }
  const forecastFor = (place: Place) => {
    const wanted = JSON.stringify(targetOf(place))
    return forecast?.places?.find((entry) => JSON.stringify(entry.target) === wanted)?.forecast
  }
  // With its sandboxes switched off the Host names no provider, and refuses a
  // remote one for the same reason as its own container.
  const own = forecastFor("local")
  const poolOff = own?.kind === "refused" && own.code === "sandbox_pool_disabled" ? own : undefined

  const { next } = forecast ?? {}
  // A process of the Host has no image and no size.
  const hasContainer = next ? whereOf(next).kind !== "process" : target.kind !== "process"

  const chosenImage =
    source.kind === "catalog"
      ? source.catalogEntryId
      : source.kind === "devcontainer"
        ? source.path
        : undefined
  const chosenEntry = catalog?.entries.find(
    (entry) => entry.id === (chosenImage ?? catalog.defaultEntryId)
  )
  const devcontainers = devcontainerPaths(declarations)
  const sizes = (catalog?.sizeClasses ?? []).filter(
    (size) => chosenEntry?.sizeClassIds?.includes(size.id) ?? true
  )
  const offeredTiers = new Set(drivers.flatMap((candidate) => candidate.availableTiers))

  return (
    <div className="space-y-4" data-testid="project-environment-place">
      <RadioGroup
        value={target.kind}
        onValueChange={(place) => {
          const picked = targetOf(place as Place)
          if (picked) update({ target: picked })
        }}
        aria-label={t("title")}
        disabled={disabled}
        className="gap-0 divide-y border-y"
      >
        {PLACES.map((place) => {
          const id = `${ids}-place-${place}`
          const unavailable = place === "provider" && providerId === undefined
          const run = unavailable ? poolOff : forecastFor(place)
          return (
            <div key={place} className="flex items-start gap-2.5 py-2.5">
              <RadioGroupItem
                id={id}
                value={place}
                aria-describedby={`${id}-result`}
                className="mt-0.5"
                disabled={disabled || unavailable || impossible(run)}
              />
              <div className="min-w-0 flex-1">
                <Label htmlFor={id} className="text-xs">
                  {place === "local"
                    ? t(host.here ? "place.localHere" : "place.localHost", { host: host.name })
                    : t(`place.${place}`)}
                </Label>
                <p
                  id={`${id}-result`}
                  className={cn("mt-0.5 text-[11px] leading-snug", toneOf(run))}
                  data-testid={`environment-place-${place}`}
                >
                  {unavailable && driver
                    ? t("noProvider")
                    : run
                      ? text.sentence(run)
                      : loading
                        ? tCard("asking")
                        : tCard("unknown")}
                </p>
                {place === "provider" && target.kind === "provider" ? (
                  <div className="mt-3 space-y-3" data-testid="environment-provider">
                    <Choice
                      id={`${ids}-provider`}
                      label={t("provider.label")}
                      hint={t("provider.hint")}
                      disabled={disabled}
                      value={target.providerId}
                      onChange={(id) => update({ target: { kind: "provider", providerId: id } })}
                      options={[
                        ...providers.map((candidate) => ({
                          value: candidate.id,
                          label: t(candidate.isDefault ? "provider.usual" : "provider.option", {
                            name: candidate.label ?? candidate.id,
                            kind: t.has(`provider.kind.${candidate.driver}`)
                              ? t(`provider.kind.${candidate.driver}`)
                              : candidate.driver,
                          }),
                        })),
                        // Kept, so that the reason it cannot run has something to point at.
                        ...(provider
                          ? []
                          : [
                              {
                                value: target.providerId,
                                label: t("provider.missing", { id: target.providerId }),
                              },
                            ]),
                      ]}
                    />
                    <FactList pane="environment-pane">
                      <FactRow label={t("provider.external")}>{t("provider.supported")}</FactRow>
                      <FactRow label={t("provider.tools")}>
                        <span className="text-amber-700 dark:text-amber-400">
                          {t("provider.unsupported")}
                        </span>
                        <Detail>{t("provider.toolsWhy")}</Detail>
                      </FactRow>
                      {provider ? (
                        <FactRow label={t("provider.tiers")}>
                          {provider.availableTiers.map((tier) => t(`tier.${tier}`)).join(", ") ||
                            tCard("unknown")}
                        </FactRow>
                      ) : null}
                    </FactList>
                  </div>
                ) : null}
              </div>
            </div>
          )
        })}
      </RadioGroup>

      <div className="grid gap-x-4 gap-y-3 @xl/environment-card:grid-cols-2">
        <Choice
          id={`${ids}-isolation`}
          label={t("isolation")}
          hint={t("isolationHint")}
          className="@xl/environment-card:col-span-2"
          disabled={disabled}
          value={runtime.isolationMinimum ?? DEFAULT}
          onChange={(value) =>
            update({ isolationMinimum: value === DEFAULT ? undefined : (value as IsolationTier) })
          }
          options={[
            { value: DEFAULT, label: t("isolationNone") },
            ...ISOLATION_TIERS.map((tier) => ({
              value: tier,
              label:
                driver && !offeredTiers.has(tier)
                  ? t("tierUnavailable", { tier: t(`tier.${tier}`) })
                  : t(`tier.${tier}`),
            })),
          ]}
        />
        {hasContainer ? (
          <>
            <Choice
              id={`${ids}-image`}
              label={t("source")}
              disabled={disabled}
              value={chosenImage ?? DEFAULT}
              onChange={(value) =>
                update({
                  source:
                    value === DEFAULT
                      ? { kind: "auto" }
                      : isDevcontainerPath(value)
                        ? { kind: "devcontainer", path: value }
                        : { kind: "catalog", catalogEntryId: value },
                  // The other image may not offer it.
                  sizeClassId: undefined,
                })
              }
              options={[
                { value: DEFAULT, label: t("sourceAuto") },
                ...(catalog?.entries ?? []).map((entry) => ({
                  value: entry.id,
                  label:
                    entry.id === catalog?.defaultEntryId
                      ? t("sourceDefault", { label: entry.label })
                      : entry.label,
                })),
                ...devcontainers.map((path) => ({
                  value: path,
                  label: t("sourceDevcontainer", { path }),
                })),
                ...(source.kind === "catalog" && !chosenEntry
                  ? [{ value: source.catalogEntryId, label: source.catalogEntryId }]
                  : []),
                ...(source.kind === "devcontainer" && !devcontainers.includes(source.path)
                  ? [
                      {
                        value: source.path,
                        label: t(
                          declarations ? "sourceDevcontainerMissing" : "sourceDevcontainer",
                          { path: source.path }
                        ),
                      },
                    ]
                  : []),
              ]}
            />
            <Choice
              id={`${ids}-size`}
              label={t("size")}
              disabled={disabled}
              value={runtime.sizeClassId ?? DEFAULT}
              onChange={(value) => update({ sizeClassId: value === DEFAULT ? undefined : value })}
              options={[
                { value: DEFAULT, label: t("sizeDefault") },
                ...sizes.map((size) => ({
                  value: size.id,
                  disabled: Boolean(size.gpu),
                  label: size.gpu
                    ? t("sizeGpuDormant", { label: size.label })
                    : t("sizeSpec", {
                        label: size.label,
                        cpu: size.cpuMillis / 1000,
                        memory: size.memoryMib,
                      }),
                })),
                ...(runtime.sizeClassId && !sizes.some((size) => size.id === runtime.sizeClassId)
                  ? [{ value: runtime.sizeClassId, label: runtime.sizeClassId }]
                  : []),
              ]}
            />
          </>
        ) : null}
      </div>

      {hasContainer ? (
        <details className="group/more" data-testid="environment-container-more">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon
              aria-hidden
              className="size-3 transition-transform group-open/more:rotate-90"
            />
            {t("more")}
          </summary>
          <div className="mt-3 grid gap-x-4 gap-y-3 @xl/environment-card:grid-cols-2">
            <Choice
              id={`${ids}-lifecycle`}
              label={t("lifecycle")}
              disabled={disabled}
              value={runtime.lifecycle ?? "persistent"}
              onChange={(value) =>
                update({ lifecycle: value === "ephemeral" ? "ephemeral" : undefined })
              }
              options={[
                { value: "persistent", label: t("lifecyclePersistent") },
                { value: "ephemeral", label: t("lifecycleEphemeral") },
              ]}
            />
            {catalog?.bundle ? (
              <Choice
                id={`${ids}-bundle`}
                label={t("bundle")}
                disabled={disabled}
                value={runtime.bundlePin?.digest ?? DEFAULT}
                onChange={(value) => {
                  const pinned = catalog.bundle?.retained.find((entry) => entry.digest === value)
                  update({
                    bundlePin: pinned && { digest: pinned.digest, releaseTag: pinned.releaseTag },
                  })
                }}
                options={[
                  {
                    value: DEFAULT,
                    label: t("bundleFollow", { tag: catalog.bundle.current.releaseTag }),
                  },
                  ...catalog.bundle.retained.map((entry) => ({
                    value: entry.digest,
                    label: t("bundlePinned", { tag: entry.releaseTag }),
                  })),
                  ...(runtime.bundlePin &&
                  !catalog.bundle.retained.some(
                    (entry) => entry.digest === runtime.bundlePin!.digest
                  )
                    ? [
                        {
                          value: runtime.bundlePin.digest,
                          label: t("bundlePinned", { tag: runtime.bundlePin.releaseTag }),
                        },
                      ]
                    : []),
                ]}
              />
            ) : catalog ? (
              <p className="self-end text-[11px] text-muted-foreground">{t("bundleNone")}</p>
            ) : null}
            <fieldset
              className="space-y-1.5 @xl/environment-card:col-span-2"
              data-testid="environment-egress"
            >
              <legend className="text-xs font-medium">{t("egress")}</legend>
              <label className="flex items-center gap-2 text-[11px]">
                <Checkbox
                  checked={runtime.egressPresetIds === undefined}
                  disabled={disabled}
                  onCheckedChange={(checked) =>
                    update({ egressPresetIds: checked === true ? undefined : [] })
                  }
                />
                {t("egressAll")}
              </label>
              {runtime.egressPresetIds &&
                (catalog?.egressPresets ?? []).map((preset) => (
                  <label key={preset.id} className="flex items-center gap-2 pl-5 text-[11px]">
                    <Checkbox
                      checked={runtime.egressPresetIds!.includes(preset.id)}
                      disabled={disabled}
                      onCheckedChange={(checked) =>
                        update({
                          egressPresetIds:
                            checked === true
                              ? [...runtime.egressPresetIds!, preset.id]
                              : runtime.egressPresetIds!.filter((id) => id !== preset.id),
                        })
                      }
                    />
                    {preset.label}
                  </label>
                ))}
            </fieldset>
            <p className="text-[11px] text-muted-foreground @xl/environment-card:col-span-2">
              {t("credentials")}
            </p>
          </div>
        </details>
      ) : null}

      <div className="space-y-2 border-t pt-3" data-testid="environment-next-run">
        <h4 className="text-xs font-medium">{t("next.title")}</h4>
        {!environment.isEnabled ? (
          <Line icon={BanIcon} tone="text-destructive" role="alert">
            {t("next.disabled")}
          </Line>
        ) : forecast ? (
          <NextRun
            forecast={forecast}
            environment={environment}
            host={host}
            disabled={disabled}
            onUseAuto={
              target.kind !== "auto" && runs(forecastFor("auto"))
                ? () => update({ target: { kind: "auto" } })
                : undefined
            }
          />
        ) : (
          <p role="status" className="text-[11px] text-muted-foreground">
            {loading ? tCard("asking") : tCard("unknown")}
          </p>
        )}
        {error !== undefined ? (
          <p role="alert" className="text-[11px] text-destructive">
            {tCard("noAnswer", { message: error })}
          </p>
        ) : null}
      </div>
    </div>
  )
}

/** The Host never allows it, or another setting here rules it out. */
function impossible(run: RunForecast | undefined): boolean {
  return (
    run?.kind === "refused" &&
    (run.code === "org_host_process_forbidden" || run.code === "host_process_isolation_conflict")
  )
}

const runs = (run: RunForecast | undefined) =>
  run !== undefined && run.kind !== "refused" && run.kind !== "failed"

/** Quiet for a place that works, marked for one that stops or gives up the sandbox. */
function toneOf(run: RunForecast | undefined): string {
  return run && (run.kind === "fallback" || !runs(run))
    ? "text-amber-700 dark:text-amber-400"
    : "text-muted-foreground"
}

function NextRun({
  forecast: { host: runHost, next, unattended, tools },
  environment,
  host,
  disabled,
  onUseAuto,
}: {
  forecast: EnvironmentForecast
  environment: ProjectEnvironmentPlaceProps["environment"]
  host: RunHostName
  disabled?: boolean
  onUseAuto?: () => void
}) {
  const t = useTranslations("projectEnvironment.runtime")
  const tCard = useTranslations("projectEnvironment.card.builtin")
  const tOutcome = useTranslations("projectEnvironment.outcome")
  const text = useRunPlaceText(host)
  const where = whereOf(next)
  const notices = "notices" in next ? next.notices : []

  const because = () => {
    const kind = environment.runtime?.target.kind ?? "follow"
    if (kind !== "follow" && kind !== "auto") return t("because.chosen")
    const picked =
      next.kind === "placed" && next.target && next.target.reason !== "requested"
        ? t(`because.auto.${next.target.reason}`)
        : undefined
    if (kind === "auto") return picked ?? t("place.auto")
    const rule = runHost.multiTenant
      ? "shared"
      : runHost.alwaysOn
        ? "always"
        : isolationRequired(environment)
          ? "isolated"
          : "desktop"
    return [t(`because.follow.${rule}`), picked].filter(Boolean).join(" ")
  }

  return (
    <div className="space-y-2">
      {runs(next) ? (
        <Line
          icon={
            next.kind === "fallback"
              ? TriangleAlertIcon
              : where.kind === "process"
                ? MonitorIcon
                : where.kind === "provider"
                  ? CloudIcon
                  : BoxIcon
          }
          tone={next.kind === "fallback" ? toneOf(next) : "text-foreground"}
        >
          {text.sentence(next)}
        </Line>
      ) : (
        <>
          <Line icon={BanIcon} tone="text-destructive" role="alert">
            {t("next.stops", { reason: text.sentence(next) })}
          </Line>
          {onUseAuto ? (
            <Button size="sm" variant="outline" disabled={disabled} onClick={onUseAuto}>
              {t("next.useAuto")}
            </Button>
          ) : null}
        </>
      )}
      {unattended ? (
        <p className={cn("text-[11px] leading-snug", toneOf(unattended))}>
          {t("next.unattended", { result: text.sentence(unattended) })}
        </p>
      ) : null}
      {tools && text.sentence(tools) !== text.sentence(next) ? (
        <p className={cn("text-[11px] leading-snug", toneOf(tools))}>
          {t("next.tools", { result: text.sentence(tools) })}
        </p>
      ) : (
        <p className="text-[11px] leading-snug text-muted-foreground">
          {tCard(runHost.alwaysOn ? "always" : "desktop")}
        </p>
      )}
      {notices.length > 0 ? (
        <ul className="space-y-0.5" data-testid="environment-next-notices">
          {notices.map((notice) => (
            <li key={notice.code} className="text-[11px] text-amber-700 dark:text-amber-400">
              {tOutcome(NOTICE_KEYS[notice.code], outcomeMessageValues(notice.detail))}
            </li>
          ))}
        </ul>
      ) : null}
      {runs(next) ? (
        <>
          <p className="text-[11px] font-medium text-muted-foreground">{t("because.title")}</p>
          <FactList pane="environment-pane">
            <FactRow label={t("because.place")}>{because()}</FactRow>
            <FactRow label={t("because.isolation")}>
              {next.kind === "placed" ? t(`tier.${next.tier}`) : t("because.noIsolation")}
            </FactRow>
            {next.kind === "placed" ? (
              <>
                <FactRow label={t("source")}>
                  {next.image ?? t("because.built")}
                  <Detail>{t(`because.image.${next.imageFrom}`)}</Detail>
                </FactRow>
                <FactRow label={t("size")}>{next.size}</FactRow>
                <FactRow label={t("because.network")}>{t(`network.${next.network}`)}</FactRow>
              </>
            ) : null}
          </FactList>
        </>
      ) : null}
    </div>
  )
}

function Line({
  icon: Icon,
  tone,
  role,
  children,
}: {
  icon: typeof BanIcon
  tone: string
  role?: "alert"
  children: React.ReactNode
}) {
  return (
    <p role={role} className={cn("flex items-start gap-1.5 text-[11px] leading-snug", tone)}>
      <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/** What a fact's value leaves open, under it. */
export function Detail({ children }: { children: React.ReactNode }) {
  return (
    <span className="mt-0.5 block text-[11px] font-normal text-muted-foreground">{children}</span>
  )
}

interface Option {
  value: string
  label: string
  disabled?: boolean
}

function Choice({
  id,
  label,
  hint,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  id: string
  label: string
  hint?: string
  value: string
  options: readonly Option[]
  onChange(value: string): void
  disabled?: boolean
  className?: string
}) {
  return (
    <div className={cn("min-w-0 space-y-1", className)}>
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          id={id}
          aria-label={label}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className="w-full min-w-0"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {hint ? (
        <p id={`${id}-hint`} className="text-[11px] leading-snug text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  )
}
