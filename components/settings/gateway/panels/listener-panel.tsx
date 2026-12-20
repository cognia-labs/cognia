"use client"

/**
 * Settings → Gateway → Listener — where the gateway binds and who may reach it.
 *
 * Leads with a live inbound network topology & security posture strip
 * (`Callers → IP allowlist → Listener bind → Public origin`) followed by the
 * listener bind settings and access control fields.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, PlusIcon, ShieldCheckIcon } from "lucide-react"

import { MotionCollapse } from "@/components/chat/motion/motion-reveal"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { isValidAllowlistEntry, isValidPublicOrigin } from "@/lib/gateway/config-schema"
import { cn } from "@/lib/utils"
import { type GatewayBindInterface } from "@/types/gateway"

import { DeferredTextInput } from "../../common/deferred-text-input"
import { NumberRow } from "../../common/number-row"
import type { GatewayPanelContext } from "../gateway-section"
import { BindTimeBadge } from "../shared/bind-time-badge"
import { ChipInput } from "../shared/chip-input"
import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"

export interface GatewayListenerPanelProps {
  ctx: GatewayPanelContext
}

/** What an empty allowlist is restored to — this machine only (Rust's default). */
export const LOOPBACK_ALLOWLIST_ENTRY = "127.0.0.1/32"

/** RFC 1918 private IPv4 ranges, offered as one-click adds for a LAN bind. */
export const PRIVATE_LAN_RANGES: readonly string[] = [
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
]

/** True when the allowlist admits this machine and nothing else. */
export function allowlistIsLoopbackOnly(allowlist: readonly string[]): boolean {
  return allowlist.length > 0 && allowlist.every((entry) => entry.trim().startsWith("127."))
}

export function GatewayListenerPanel({ ctx }: GatewayListenerPanelProps) {
  const t = useTranslations("settings.gateway")
  const { config, persist, pendingRestartFields } = ctx
  const [publicOriginError, setPublicOriginError] = useState(false)

  const commitPublicOrigin = useCallback(
    (next: string) => {
      if (!isValidPublicOrigin(next)) {
        setPublicOriginError(true)
        return
      }
      setPublicOriginError(false)
      void persist({ publicOrigin: next.trim() === "" ? null : next.trim() })
    },
    [persist]
  )

  const lan = config.bindInterface === "lan"
  const allowlistEmpty = config.allowlist.length === 0
  const lanUnreachable = lan && allowlistIsLoopbackOnly(config.allowlist)
  const bindPending =
    pendingRestartFields.includes("port") || pendingRestartFields.includes("bindInterface")

  const posture = allowlistEmpty
    ? { variant: "destructive" as const, label: t("postureEmpty"), tone: "danger" as const }
    : lanUnreachable
      ? { variant: "warning" as const, label: t("postureLanBlocked"), tone: "warn" as const }
      : lan
        ? { variant: "secondary" as const, label: t("postureLanSafe"), tone: "ok" as const }
        : { variant: "success" as const, label: t("postureLocal"), tone: "ok" as const }

  return (
    <GatewayPanelStack>
      <div className="space-y-2" data-testid="gateway-listener-topology">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">{t("topologyHeading")}</span>
          <Badge variant={posture.variant} className="text-[10px]">
            {posture.label}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/45 p-3 text-xs">
          <TopologyNode
            label={t("topologyCaller")}
            value={lan ? t("topologyCallerLan") : "127.0.0.1"}
          />
          <span className="text-muted-foreground" aria-hidden>
            →
          </span>
          <TopologyNode
            label={t("topologyAllowlist")}
            value={
              allowlistEmpty
                ? t("topologyAllowlistEmpty")
                : t("topologyAllowlistCount", {
                    count: config.allowlist.length,
                    first: config.allowlist[0],
                  })
            }
            tone={posture.tone}
          />
          <span className="text-muted-foreground" aria-hidden>
            →
          </span>
          <TopologyNode
            label={t("topologyListener")}
            value={`${lan ? "0.0.0.0" : "127.0.0.1"}:${config.port}`}
            tone={bindPending ? "warn" : "ok"}
          />
          {config.publicOrigin ? (
            <>
              <span className="text-muted-foreground" aria-hidden>
                →
              </span>
              <TopologyNode label={t("topologyOrigin")} value={config.publicOrigin} />
            </>
          ) : null}
        </div>
      </div>

      <GatewayPanelSection title={t("listenerHeading")} description={t("listenerHelp")}>
        <NumberRow
          id="gw-port"
          label={t("port")}
          help={t("portHelp")}
          adornment={<BindTimeBadge field="port" pending={pendingRestartFields} />}
          value={config.port}
          min={1024}
          max={65535}
          onCommit={(v) => void persist({ port: v })}
        />

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Label id="gw-bind-interface-label">{t("bindInterface")}</Label>
            <BindTimeBadge field="bindInterface" pending={pendingRestartFields} />
          </div>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            spacing={1}
            className="flex-wrap"
            value={config.bindInterface}
            onValueChange={(value) => {
              if (value) void persist({ bindInterface: value as GatewayBindInterface })
            }}
            aria-labelledby="gw-bind-interface-label"
          >
            {(["loopback", "lan"] as const).map((iface) => (
              <ToggleGroupItem
                key={iface}
                value={iface}
                aria-label={t(iface === "loopback" ? "bindLoopback" : "bindLan")}
              >
                {t(iface === "loopback" ? "bindLoopback" : "bindLan")}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p className="text-xs text-muted-foreground">{t("bindHelp")}</p>
          <MotionCollapse open={lan}>
            <Alert>
              <AlertTriangleIcon />
              <AlertDescription>{t("lanWarning")}</AlertDescription>
            </Alert>
          </MotionCollapse>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor="gw-public-origin">{t("publicOrigin")}</Label>
            <Badge variant="outline" className="text-[10px] font-normal">
              {t("liveBadge")}
            </Badge>
          </div>
          <DeferredTextInput
            id="gw-public-origin"
            value={config.publicOrigin ?? ""}
            onCommit={commitPublicOrigin}
            placeholder={t("publicOriginPlaceholder")}
            aria-label={t("publicOrigin")}
            aria-invalid={publicOriginError}
            data-testid="gateway-public-origin"
          />
          <p className="text-xs text-muted-foreground">{t("publicOriginHelp")}</p>
          <MotionCollapse open={publicOriginError}>
            <Alert variant="destructive" data-testid="gateway-public-origin-error">
              <AlertTriangleIcon />
              <AlertDescription>{t("publicOriginInvalid")}</AlertDescription>
            </Alert>
          </MotionCollapse>
        </div>
      </GatewayPanelSection>

      <GatewayPanelSection
        icon={<ShieldCheckIcon className="size-4" />}
        title={t("accessHeading")}
        description={t("accessHelp")}
      >
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Label>{t("allowlist")}</Label>
            <BindTimeBadge field="allowlist" pending={pendingRestartFields} />
          </div>
          <ChipInput
            values={config.allowlist}
            onCommit={(next) => void persist({ allowlist: next })}
            validate={(value) => (isValidAllowlistEntry(value) ? null : t("allowlistInvalid"))}
            placeholder={t("allowlistPlaceholder")}
            ariaLabel={t("allowlist")}
            addLabel={t("add")}
            removeLabel={t("remove")}
          />
          <p className="text-xs text-muted-foreground">{t("allowlistHelp")}</p>
          <MotionCollapse open={allowlistEmpty}>
            <Alert variant="destructive" data-testid="gateway-allowlist-empty">
              <AlertTriangleIcon />
              <AlertDescription className="flex w-full flex-col gap-2">
                <p>{t("allowlistEmpty")}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="self-start"
                  onClick={() => void persist({ allowlist: [LOOPBACK_ALLOWLIST_ENTRY] })}
                  data-testid="gateway-allowlist-restore-loopback"
                >
                  {t("allowlistRestoreLoopback", { entry: LOOPBACK_ALLOWLIST_ENTRY })}
                </Button>
              </AlertDescription>
            </Alert>
          </MotionCollapse>
          <MotionCollapse open={lanUnreachable}>
            <Alert data-testid="gateway-lan-unreachable">
              <AlertTriangleIcon />
              <AlertDescription className="flex w-full flex-col gap-2">
                <p>{t("lanAllowlistLoopbackOnly")}</p>
                <div className="flex flex-wrap gap-2">
                  {PRIVATE_LAN_RANGES.map((range) => (
                    <Button
                      key={range}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="font-mono text-xs"
                      onClick={() => void persist({ allowlist: [...config.allowlist, range] })}
                      aria-label={t("allowlistAddRangeAria", { range })}
                      data-testid={`gateway-allowlist-add-${range}`}
                    >
                      <PlusIcon className="size-3.5" aria-hidden />
                      {range}
                    </Button>
                  ))}
                </div>
              </AlertDescription>
            </Alert>
          </MotionCollapse>
        </div>

        <NumberRow
          id="gw-rate-limit"
          label={t("rateLimit")}
          help={t("rateLimitHelp")}
          adornment={<BindTimeBadge field="rateLimitPerMin" pending={pendingRestartFields} />}
          value={config.rateLimitPerMin}
          min={1}
          max={60000}
          onCommit={(v) => void persist({ rateLimitPerMin: v })}
        />
      </GatewayPanelSection>
    </GatewayPanelStack>
  )
}

function TopologyNode({
  label,
  value,
  tone = "ok",
}: {
  label: string
  value: string
  tone?: "ok" | "warn" | "danger"
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-0.5 rounded-md border bg-card px-2.5 py-1.5",
        tone === "warn" && "border-warning/60",
        tone === "danger" && "border-destructive/60"
      )}
    >
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="max-w-48 truncate font-mono text-xs font-medium">{value}</span>
    </div>
  )
}
