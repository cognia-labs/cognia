"use client"

/**
 * Settings → Network Proxy → Test (N1 / N8).
 *
 * Exercises the active proxy configuration against a user-supplied URL (or
 * quick AI/cloud preset targets) and surfaces:
 *   - Accurate reachability classification (`401`/`405` on unauthenticated API
 *     endpoints count as reachable, not a false-negative red error)
 *   - DNS / TCP / TLS setup times of a separate connection to the same target
 *   - One-click batch probe across common endpoints
 *
 * A result belongs to the target and the network path it was measured on: it
 * names the target, and it is dropped when the path changes.
 */

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { invoke } from "@tauri-apps/api/core"
import { CheckCircle2Icon, AlertTriangleIcon, ZapIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

import { onNetworkPathChange } from "@/lib/network/proxy-events"
import { isTauri } from "@/lib/tauri"
import type { ExtendedProxyTestResult } from "@/types/network/proxy"

/** Preset probe targets (brand/host names are language-neutral identifiers). */
export const PROXY_TEST_PRESETS: ReadonlyArray<{ id: string; label: string; url: string }> = [
  { id: "anthropic", label: "Anthropic", url: "https://api.anthropic.com/v1/messages" },
  { id: "openai", label: "OpenAI", url: "https://api.openai.com/v1/models" },
  { id: "github", label: "GitHub", url: "https://api.github.com" },
  { id: "cloudflare", label: "Cloudflare", url: "https://1.1.1.1/cdn-cgi/trace" },
]

function msOrDash(value: number | undefined): string {
  return typeof value === "number" ? `${Math.round(value)} ms` : "—"
}

function TimingBreakdownBar({ result }: { result: ExtendedProxyTestResult }) {
  const t = useTranslations("settings.network")
  const dns = result.dnsMs ?? 0
  const tcp = result.tcpMs ?? 0
  const tls = result.tlsMs ?? 0
  const total = dns + tcp + tls
  if (total <= 0) return null
  const pct = (n: number) => `${Math.max(n > 0 ? 4 : 0, Math.round((n / total) * 100))}%`
  return (
    <div className="space-y-1.5 pt-1" data-testid="proxy-test-segments">
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
        {dns > 0 && <div className="bg-sky-500" style={{ width: pct(dns) }} />}
        {tcp > 0 && <div className="bg-teal-500" style={{ width: pct(tcp) }} />}
        {tls > 0 && <div className="bg-violet-500" style={{ width: pct(tls) }} />}
      </div>
      <p className="font-mono text-[11px] text-muted-foreground">
        {t("test.segments", {
          dns: msOrDash(result.dnsMs),
          tcp: msOrDash(result.tcpMs),
          tls: msOrDash(result.tlsMs),
        })}
      </p>
      <p className="text-[11px] text-muted-foreground">
        {t(result.route?.kind === "proxy" ? "test.segmentsProxyHint" : "test.segmentsHint")}
      </p>
    </div>
  )
}

export function NetworkTestTab() {
  const t = useTranslations("settings.network")
  const [url, setUrl] = useState(PROXY_TEST_PRESETS[0].url)
  const [running, setRunning] = useState(false)
  const [batchRunning, setBatchRunning] = useState(false)
  const [result, setResult] = useState<{ url: string; outcome: ExtendedProxyTestResult } | null>(
    null
  )
  /** The path changed while a test was running, so its answer was not shown. */
  const [interrupted, setInterrupted] = useState(false)
  const [batchResults, setBatchResults] = useState<
    Array<{ id: string; label: string; url: string; result: ExtendedProxyTestResult }>
  >([])
  /** Counts path changes; -1 once the tab is gone. */
  const path = useRef(0)
  const testing = useRef(0)

  useEffect(() => {
    path.current = 0
    const stop = onNetworkPathChange(() => {
      path.current += 1
      setResult(null)
      setBatchResults([])
      setInterrupted(testing.current > 0)
    })
    return () => {
      stop()
      path.current = -1
    }
  }, [])

  const probeUrl = async (targetUrl: string): Promise<ExtendedProxyTestResult> => {
    try {
      return await invoke<ExtendedProxyTestResult>("proxy_test", {
        input: { url: targetUrl, timeoutMs: 10000 },
      })
    } catch (e) {
      return {
        ok: false,
        reachability: "transport-failed",
        error: String(e),
      }
    }
  }

  /** Run `test` and show what it found, unless the path changed under it. */
  const measure = async <T,>(test: () => Promise<T>, show: (outcome: T) => void) => {
    const startedOn = path.current
    setInterrupted(false)
    testing.current += 1
    try {
      const outcome = await test()
      if (path.current === startedOn) show(outcome)
    } finally {
      testing.current -= 1
    }
  }

  const run = async () => {
    if (!isTauri()) return
    const target = url.trim()
    setRunning(true)
    setResult(null)
    await measure(
      () => probeUrl(target),
      (outcome) => setResult({ url: target, outcome })
    )
    setRunning(false)
  }

  const runBatch = async () => {
    if (!isTauri()) return
    setBatchRunning(true)
    setBatchResults([])
    await measure(
      () =>
        Promise.all(
          PROXY_TEST_PRESETS.map(async (preset) => ({
            ...preset,
            result: await probeUrl(preset.url),
          }))
        ),
      setBatchResults
    )
    setBatchRunning(false)
  }

  const statusHeading = (r: ExtendedProxyTestResult): string => {
    if (r.reachability === "auth-required") return t("test.authRequiredReachable")
    if (r.ok && r.reachability === "http-error") return t("test.answeredReachable")
    if (r.reachability === "proxy-auth-required") return t("test.proxyAuthRequired")
    return r.ok ? t("test.success") : t("test.failure")
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label className="text-sm">{t("test.urlLabel")}</Label>
        <div className="flex flex-wrap gap-2">
          <Input
            className="min-w-0 flex-1"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://api.anthropic.com"
            aria-label={t("test.urlLabel")}
          />
          <Button onClick={run} disabled={!isTauri() || running || !url.trim()}>
            {running ? t("test.running") : t("test.run")}
          </Button>
          {isTauri() && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void runBatch()}
              disabled={batchRunning}
              data-testid="proxy-test-batch"
            >
              <ZapIcon className="mr-1.5 size-3.5" aria-hidden />
              {batchRunning ? t("test.batchRunning") : t("test.batchRun")}
            </Button>
          )}
        </div>
        <div
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
          aria-label={t("test.presetsLabel")}
        >
          {PROXY_TEST_PRESETS.map((preset) => (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={url === preset.url ? "default" : "outline"}
              className="h-6 rounded-full px-2.5 text-[11px]"
              onClick={() => setUrl(preset.url)}
              data-testid={`proxy-test-preset-${preset.id}`}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      </div>

      {!isTauri() && <p className="text-xs text-muted-foreground">{t("test.webUnsupported")}</p>}

      {interrupted && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="proxy-test-stale">
          {t("test.interrupted")}
        </p>
      )}

      {result && (
        <Card>
          <CardContent className="space-y-2 p-4">
            <div className="flex items-center gap-2">
              {result.outcome.ok ? (
                <CheckCircle2Icon className="size-4 text-primary" />
              ) : (
                <AlertTriangleIcon className="size-4 text-destructive" />
              )}
              <span className="text-sm font-medium">{statusHeading(result.outcome)}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="col-span-2">
                <span className="text-muted-foreground">{t("test.targetLabel")}: </span>
                <span className="font-mono break-all" data-testid="proxy-test-target">
                  {result.url}
                </span>
              </div>
              {result.outcome.status !== undefined && (
                <div>
                  <span className="text-muted-foreground">{t("test.statusLabel")}: </span>
                  <span className="font-mono">{result.outcome.status}</span>
                </div>
              )}
              <div data-testid="proxy-test-latency">
                <span className="text-muted-foreground">
                  {t(result.outcome.error ? "test.failedAfter" : "test.latencyMs")}:{" "}
                </span>
                <span className="font-mono">{msOrDash(result.outcome.latencyMs)}</span>
              </div>
              {result.outcome.route?.kind === "proxy" && (
                <div className="col-span-2">
                  <span className="text-muted-foreground">{t("test.proxyUrl")}: </span>
                  <span className="font-mono break-all">
                    {result.outcome.route.protocol}://{result.outcome.route.host}:
                    {result.outcome.route.port}
                  </span>
                </div>
              )}
              {result.outcome.route?.kind === "direct" && (
                <div className="col-span-2 text-muted-foreground">{t("test.directConnection")}</div>
              )}
              {result.outcome.error && (
                <div className="col-span-2 space-y-1 text-destructive">
                  {result.outcome.failure && (
                    <p data-testid="proxy-test-failure">
                      {t(`test.failureKind.${result.outcome.failure}`)}
                    </p>
                  )}
                  <p className="break-all">{result.outcome.error}</p>
                </div>
              )}
            </div>
            <TimingBreakdownBar result={result.outcome} />
          </CardContent>
        </Card>
      )}

      {batchResults.length > 0 && (
        <Card data-testid="proxy-test-batch-results">
          <CardContent className="divide-y p-3 text-xs">
            {batchResults.map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.label}</span>
                  <Badge variant={row.result.ok ? "secondary" : "destructive"}>
                    {statusHeading(row.result)}
                  </Badge>
                  {row.result.status !== undefined && (
                    <span className="font-mono text-muted-foreground">{row.result.status}</span>
                  )}
                  {row.result.failure && (
                    <span className="text-muted-foreground">
                      {t(`test.failureKind.${row.result.failure}`)}
                    </span>
                  )}
                </div>
                <span className="font-mono text-muted-foreground">
                  {msOrDash(row.result.latencyMs)}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
