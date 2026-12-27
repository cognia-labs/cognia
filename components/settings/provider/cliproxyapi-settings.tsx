"use client"

/**
 * CLIProxyAPI Settings Component
 * Server address, model list and a link to the WebUI. Routing, retry, quota and
 * streaming rules belong to the server and are set in its own WebUI.
 * https://help.router-for.me
 */

import { useState, useEffect, useCallback, useRef } from "react"
import { useTranslations } from "next-intl"
import { useCopy } from "@/hooks/ui/use-copy"
import {
  Server,
  RefreshCw,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  Loader2,
  Settings2,
  Globe,
  Check,
  Copy,
  Zap,
  LayoutDashboard,
  List,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Badge } from "@/components/ui/badge"
import { useSettingsStore } from "@/stores"
import type { UserProviderSettings } from "@cognia/provider-types"
import {
  getServerAddress,
  getWebUIURL,
  testConnection,
  withServerAddress,
} from "@cognia/provider-core/providers/cliproxyapi"
import { getActiveCredential, hasAnyCredential } from "@cognia/provider-core/providers/completeness"
import { discoverCLIProxyAPIModels } from "@cognia/provider-core/providers/model-discovery"
import { DraftInput } from "./draft-input"

interface CLIProxyAPISettingsProps {
  className?: string
}

/** What a test or a model list was asked with: another address or key has its own answer. */
function connectionOf(row: UserProviderSettings | undefined): string {
  return JSON.stringify([row?.baseURL, row?.apiKey, row?.apiKeys, row?.apiKeyRotationEnabled])
}

type ConnectionTest = Awaited<ReturnType<typeof testConnection>>

export function CLIProxyAPISettings({ className }: CLIProxyAPISettingsProps) {
  const t = useTranslations("providers")
  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const updateProviderSettings = useSettingsStore((state) => state.updateProviderSettings)

  const settings = providerSettings.cliproxyapi
  const baseURL = settings?.baseURL
  const enabled = settings?.enabled
  const hasKey = hasAnyCredential(settings)
  const connection = connectionOf(settings)

  const [test, setTest] = useState<{ connection: string; result?: ConnectionTest } | null>(null)
  const isConnectionTesting = test?.connection === connection && !test.result
  const testResult = test?.connection === connection ? test.result : undefined

  const [isModelsLoading, setIsModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)

  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false)
  const [isModelsOpen, setIsModelsOpen] = useState(false)

  // The base URL is where requests go, so it alone says which server this is.
  const address = getServerAddress(baseURL)
  const webUIURL = getWebUIURL(baseURL)
  const availableModels = settings?.discoveredModels ?? []

  const updateAddress = (change: Parameters<typeof withServerAddress>[1]) =>
    updateProviderSettings("cliproxyapi", (row) => ({
      baseURL: withServerAddress(row?.baseURL, change),
    }))

  const handleTestConnection = useCallback(async () => {
    const apiKey = getActiveCredential(settings)
    if (!apiKey) return
    setTest({ connection })
    const result = await testConnection(apiKey, baseURL)
    // A test of another connection started meanwhile keeps its place.
    setTest((current) => (current?.connection === connection ? { connection, result } : current))
  }, [settings, connection, baseURL])

  const handleFetchModels = async () => {
    const apiKey = getActiveCredential(settings)
    if (!apiKey) return

    setIsModelsLoading(true)
    setModelsError(null)

    try {
      const models = await discoverCLIProxyAPIModels({ apiKey, baseURL })
      await updateProviderSettings("cliproxyapi", (row) =>
        connectionOf(row) === connection
          ? { discoveredModels: models, discoveredModelsLastFetched: Date.now() }
          : null
      )
    } catch (error) {
      setModelsError(error instanceof Error ? error.message : t("fetchModelsFailed"))
    } finally {
      setIsModelsLoading(false)
    }
  }

  const { copied: copiedUrl, copy: copyApiUrl } = useCopy({
    resetMs: 2000,
    scope: "settings.provider",
  })

  // Test again when the address or the key changes. The handler is read
  // through a ref: it also changes with every other field of the row, and
  // those say nothing about the connection.
  const handleTestConnectionRef = useRef(handleTestConnection)
  useEffect(() => {
    handleTestConnectionRef.current = handleTestConnection
  }, [handleTestConnection])
  useEffect(() => {
    if (!hasKey || !enabled) return
    const timer = setTimeout(() => {
      void handleTestConnectionRef.current()
    }, 300)
    return () => clearTimeout(timer)
  }, [connection, hasKey, enabled])

  if (!enabled) {
    return null
  }

  return (
    <div className={className}>
      {/* Connection Status Card */}
      <Card className="mb-4">
        <CardHeader className="py-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-blue-500" />
              <CardTitle className="text-sm">{t("serverStatus")}</CardTitle>
              {testResult?.success && (
                <Badge variant="success" className="text-xs">
                  <Check className="h-3 w-3 mr-1" />
                  {t("connected")}
                </Badge>
              )}
              {testResult?.success === false && (
                <Badge variant="destructive" className="text-xs">
                  <AlertCircle className="h-3 w-3 mr-1" />
                  {t("status.error")}
                </Badge>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleTestConnection()}
              disabled={isConnectionTesting || !hasKey}
            >
              {isConnectionTesting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="py-2">
          {testResult?.success === false ? (
            <div className="flex items-center gap-2 text-sm text-destructive">
              <AlertCircle className="h-4 w-4" />
              {testResult.message}
            </div>
          ) : testResult?.success && address ? (
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <p className="text-muted-foreground">{t("endpoint")}</p>
                <div className="flex items-center gap-2">
                  <code className="text-xs bg-muted px-1.5 py-0.5 rounded">
                    {address.host}:{address.port}
                  </code>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => void copyApiUrl(withServerAddress(baseURL, {}))}
                      >
                        {copiedUrl ? (
                          <Check className="h-3 w-3 text-green-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{copiedUrl ? t("copied") : t("copyApiUrl")}</TooltipContent>
                  </Tooltip>
                </div>
              </div>
              {Boolean(testResult.latency) && (
                <div>
                  <p className="text-muted-foreground">{t("latency")}</p>
                  <p className="font-medium text-green-600">{testResult.latency}ms</p>
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("clickRefreshToTest")}</p>
          )}
        </CardContent>
      </Card>

      {/* WebUI Access Card */}
      <Card className="mb-4">
        <CardHeader className="py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <LayoutDashboard className="h-4 w-4 text-purple-500" />
              <CardTitle className="text-sm">{t("managementWebUI")}</CardTitle>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => webUIURL && window.open(webUIURL, "_blank", "noopener,noreferrer")}
              disabled={!testResult?.success}
            >
              <ExternalLink className="h-4 w-4 mr-2" />
              {t("openWebUI")}
            </Button>
          </div>
          <CardDescription className="text-xs">{t("webUIDescription")}</CardDescription>
        </CardHeader>
        {webUIURL && (
          <CardContent className="py-2">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Globe className="h-3 w-3" />
              <a
                href={webUIURL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline"
              >
                {webUIURL}
              </a>
            </div>
          </CardContent>
        )}
      </Card>

      {/* Available Models Section */}
      <Collapsible open={isModelsOpen} onOpenChange={setIsModelsOpen}>
        <Card className="mb-4">
          <CollapsibleTrigger asChild>
            <CardHeader className="cursor-pointer hover:bg-muted/50 transition-colors py-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <List className="h-4 w-4" />
                  <CardTitle className="text-sm">{t("availableModels")}</CardTitle>
                  {availableModels.length > 0 && (
                    <Badge variant="secondary" className="ml-2">
                      {availableModels.length}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleFetchModels()
                    }}
                    disabled={isModelsLoading || !hasKey}
                  >
                    {isModelsLoading ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                  </Button>
                  {isModelsOpen ? (
                    <ChevronUp className="h-4 w-4" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                </div>
              </div>
              <CardDescription className="text-xs">{t("modelsAvailableThrough")}</CardDescription>
            </CardHeader>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CardContent className="pt-0">
              {modelsError ? (
                <div className="flex items-center gap-2 text-sm text-destructive">
                  <AlertCircle className="h-4 w-4" />
                  {modelsError}
                </div>
              ) : availableModels.length > 0 ? (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  {availableModels.map((model) => (
                    <div
                      key={model.id}
                      className="flex items-center justify-between p-2 rounded-lg border border-transparent bg-muted/60 text-sm"
                    >
                      <div className="flex items-center gap-2">
                        <Zap className="h-3 w-3 text-muted-foreground" />
                        <span className="font-mono text-xs">{model.id}</span>
                      </div>
                      {model.provider && (
                        <Badge variant="outline" className="text-xs">
                          {model.provider}
                        </Badge>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">
                  {t("clickRefreshToLoad")}
                </p>
              )}
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      {/* Server Configuration Section */}
      <Collapsible open={isAdvancedOpen} onOpenChange={setIsAdvancedOpen}>
        <Card>
          <CollapsibleTrigger asChild>
            <CardHeader className="cursor-pointer hover:bg-muted/50 transition-colors py-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Settings2 className="h-4 w-4" />
                  <CardTitle className="text-sm">{t("serverConfiguration")}</CardTitle>
                </div>
                {isAdvancedOpen ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </div>
              <CardDescription className="text-xs">{t("configDescription")}</CardDescription>
            </CardHeader>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CardContent className="pt-0 space-y-4">
              {/* Host and Port */}
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="cliproxy-host" className="text-xs">
                    {t("host")}
                  </Label>
                  <DraftInput
                    id="cliproxy-host"
                    identity="cliproxy-host"
                    placeholder={
                      /* i18n-exempt: the loopback hostname, identical in every language */ "localhost"
                    }
                    value={address?.host ?? ""}
                    onCommit={(host) => void updateAddress({ host: host.trim() || "localhost" })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="cliproxy-port" className="text-xs">
                    {t("port")}
                  </Label>
                  <DraftInput
                    id="cliproxy-port"
                    identity="cliproxy-port"
                    type="number"
                    placeholder="8317"
                    value={address ? String(address.port) : ""}
                    onCommit={(port) => void updateAddress({ port: parseInt(port) || 8317 })}
                  />
                </div>
              </div>

              {/* Documentation Link */}
              <div className="text-xs text-muted-foreground pt-2">
                <a
                  href="https://help.router-for.me/configuration/options.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-primary hover:underline"
                >
                  {t("viewDocumentation")} <ExternalLink className="h-3 w-3" />
                </a>
              </div>
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>
    </div>
  )
}
