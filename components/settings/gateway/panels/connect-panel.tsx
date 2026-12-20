"use client"

/**
 * Settings → Gateway → Client connect.
 *
 * Dedicated onboarding panel promoted out of the bottom of Overview:
 * - Role alias selection (`primary` / `helper`) shared by installed CLI clients
 *   and protocol snippets.
 * - One-click local CLI configuration (`GatewayClientConnections`) with
 *   pre-apply config diff previews and safe backup/restore.
 * - Multi-protocol environment & cURL snippets covering all four inbound
 *   protocols implemented by the Rust gateway (Anthropic, OpenAI, Gemini,
 *   Ollama).
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { KeyRoundIcon, PlugIcon, TerminalSquareIcon } from "lucide-react"
import { toast } from "sonner"

import { Snippet, SnippetCopyButton, SnippetInput } from "@/components/ai-elements/snippet"
import { Button } from "@/components/ui/button"
import { InputGroupTextarea } from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { shellQuote } from "@/lib/mcp/config-transfer"

import { GatewayClientConnections } from "../gateway-client-connections"
import type { GatewayNavigate, GatewayPanelContext } from "../gateway-section"
import { GatewayPanelSection, GatewayPanelStack } from "../shared/panel-section"
import { gatewayClientOrigin } from "./overview-panel"

type ProtocolTab = "anthropic" | "openai" | "gemini" | "ollama" | "curl"

export interface GatewayConnectPanelProps {
  ctx: GatewayPanelContext
  onNavigate: GatewayNavigate
}

export function GatewayConnectPanel({ ctx, onNavigate }: GatewayConnectPanelProps) {
  const t = useTranslations("settings.gateway")
  const { config, status } = ctx
  const [primaryAlias, setPrimaryAlias] = useState("")
  const [helperAlias, setHelperAlias] = useState("")
  const [protoTab, setProtoTab] = useState<ProtocolTab>("anthropic")

  const running = status?.running ?? false
  const origin = gatewayClientOrigin(config, status)
  const aliases = status?.modelAliases ?? []
  const selectedPrimary = aliases.includes(primaryAlias) ? primaryAlias : aliases[0]
  const selectedHelper = aliases.includes(helperAlias)
    ? helperAlias
    : (aliases[1] ?? selectedPrimary)

  // Match exact env var names read by each upstream CLI / SDK (see
  // `crates/cognia-agents/src/gateway_config.rs` for Gemini's GOOGLE_GEMINI_BASE_URL).
  const protocolSnippets: Record<ProtocolTab, { code: string; multiline: boolean }> = {
    anthropic: {
      multiline: true,
      code: [
        `export ANTHROPIC_BASE_URL=${shellQuote(origin)}`,
        'export ANTHROPIC_API_KEY="$COGNIA_GATEWAY_KEY"',
        ...(selectedPrimary ? [`export ANTHROPIC_MODEL=${shellQuote(selectedPrimary)}`] : []),
        ...(selectedHelper
          ? [`export ANTHROPIC_DEFAULT_HAIKU_MODEL=${shellQuote(selectedHelper)}`]
          : []),
      ].join("\n"),
    },
    openai: {
      multiline: true,
      code: [
        `export OPENAI_BASE_URL=${shellQuote(`${origin}/v1`)}`,
        'export OPENAI_API_KEY="$COGNIA_GATEWAY_KEY"',
      ].join("\n"),
    },
    gemini: {
      multiline: true,
      code: [
        `export GOOGLE_GEMINI_BASE_URL=${shellQuote(origin)}`,
        'export GEMINI_API_KEY="$COGNIA_GATEWAY_KEY"',
        ...(selectedPrimary ? [`export GEMINI_MODEL=${shellQuote(selectedPrimary)}`] : []),
      ].join("\n"),
    },
    ollama: {
      multiline: true,
      code: [
        `export OLLAMA_HOST=${shellQuote(origin)}`,
        `# curl ${shellQuote(`${origin}/api/tags`)}`,
      ].join("\n"),
    },
    curl: {
      multiline: false,
      code: `curl -H "Authorization: Bearer $COGNIA_GATEWAY_KEY" ${shellQuote(`${origin}/v1/models`)}`,
    },
  }

  return (
    <GatewayPanelStack>
      <GatewayPanelSection
        icon={<PlugIcon className="size-4" />}
        title={t("connectHeading")}
        description={t("connectHelp")}
      >
        <div className="space-y-2">
          <p className="text-xs font-medium">{t("roleModelsTitle")}</p>
          <p className="text-xs text-muted-foreground">{t("roleModelsHelp")}</p>
          {aliases.length > 0 && selectedPrimary && selectedHelper ? (
            <>
              <p className="text-[11px] text-muted-foreground">{t("roleAliasesLive")}</p>
              <div className="grid grid-cols-1 gap-2 @md/gateway-pane:grid-cols-2">
                {(
                  [
                    ["primary", t("rolePrimaryAlias"), selectedPrimary, setPrimaryAlias],
                    ["helper", t("roleHelperAlias"), selectedHelper, setHelperAlias],
                  ] as const
                ).map(([id, label, value, onChange]) => (
                  <div key={id} className="space-y-1">
                    <Label htmlFor={`gw-role-${id}`} className="text-xs">
                      {label}
                    </Label>
                    <Select value={value} onValueChange={onChange}>
                      <SelectTrigger
                        id={`gw-role-${id}`}
                        className="w-full text-xs"
                        aria-label={label}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {aliases.map((alias) => (
                          <SelectItem key={alias} value={alias}>
                            {alias}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">{t("roleAliasesUnavailable")}</p>
          )}
        </div>

        <GatewayClientConnections
          primaryAlias={selectedPrimary}
          helperAlias={selectedHelper}
          origin={origin}
          running={running}
          accountGeneration={status?.accountGeneration}
        />
      </GatewayPanelSection>

      <GatewayPanelSection
        icon={<TerminalSquareIcon className="size-4" />}
        title={t("protoSnippetsHeading")}
        description={t("protoSnippetsHelp")}
      >
        <Tabs
          value={protoTab}
          onValueChange={(value) => setProtoTab(value as ProtocolTab)}
          className="gap-3"
          data-testid="gateway-protocol-tabs"
        >
          <TabsList className="h-auto flex-wrap">
            <TabsTrigger value="anthropic" className="text-xs">
              {t("protoTabAnthropic")}
            </TabsTrigger>
            <TabsTrigger value="openai" className="text-xs">
              {t("protoTabOpenai")}
            </TabsTrigger>
            <TabsTrigger value="gemini" className="text-xs">
              {t("protoTabGemini")}
            </TabsTrigger>
            <TabsTrigger value="ollama" className="text-xs">
              {t("protoTabOllama")}
            </TabsTrigger>
            <TabsTrigger value="curl" className="text-xs">
              {t("protoTabCurl")}
            </TabsTrigger>
          </TabsList>

          {(Object.keys(protocolSnippets) as ProtocolTab[]).map((tabId) => {
            const snippet = protocolSnippets[tabId]
            return (
              <TabsContent key={tabId} value={tabId} className="mt-0">
                <Snippet code={snippet.code} className="min-w-0">
                  {snippet.multiline ? (
                    <InputGroupTextarea
                      id={`gw-proto-snippet-${tabId}`}
                      aria-label={t(
                        tabId === "anthropic"
                          ? "protoTabAnthropic"
                          : tabId === "openai"
                            ? "protoTabOpenai"
                            : tabId === "gemini"
                              ? "protoTabGemini"
                              : "protoTabOllama"
                      )}
                      className="min-h-24 text-xs"
                      readOnly
                      value={snippet.code}
                    />
                  ) : (
                    <SnippetInput
                      id="gw-proto-snippet-curl"
                      aria-label={t("verifySnippet")}
                      className="text-xs"
                    />
                  )}
                  <SnippetCopyButton
                    aria-label={`${t("copy")} ${tabId}`}
                    title={t("copy")}
                    onCopy={() => toast.success(t("copied"))}
                    onError={(error) =>
                      toast.error(error instanceof Error ? error.message : t("copyFailed"))
                    }
                  />
                </Snippet>
              </TabsContent>
            )
          })}
        </Tabs>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t("authNote")}</p>
          {status && !status.hasToken ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onNavigate("keys")}
              data-testid="gateway-connect-create-key"
            >
              <KeyRoundIcon className="size-3" aria-hidden />
              {t("createKey")}
            </Button>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-3 border-t pt-3 text-xs @lg/gateway-pane:grid-cols-2">
          <div className="space-y-1">
            <p className="font-medium">{t("ordinaryClientsTitle")}</p>
            <p className="text-muted-foreground">{t("ordinaryClientsHelp")}</p>
          </div>
          <div className="space-y-1">
            <p className="font-medium">{t("managedTasksTitle")}</p>
            <p className="text-muted-foreground">{t("managedTasksHelp")}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => onNavigate("tickets")}>
              {t("managedTasksOpen")}
            </Button>
          </div>
        </div>

        <p className="border-t pt-3 text-xs text-muted-foreground">
          {t("headlessCredentialsHelp")}
        </p>
        {config.publicOrigin ? (
          <p className="text-xs text-muted-foreground" data-testid="gateway-origin-note">
            {t("connectUsesPublicOrigin")}
          </p>
        ) : status?.bindInterface === "lan" ? (
          <p className="text-xs text-muted-foreground" data-testid="gateway-origin-note">
            {t("connectLanNote")}
          </p>
        ) : null}
      </GatewayPanelSection>
    </GatewayPanelStack>
  )
}
