"use client"

/**
 * A sandboxed run's receipt (ADR-0269 C8), in words.
 *
 * Two readers: the placement badge shows the agent's last run in a few lines,
 * and the run detail lists every sandbox its turn started in full. Both read
 * the receipt the same way, so a figure the Host marked as sampled reads as
 * "about" everywhere and one it could not read says why, never zero.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"

import { useSandboxRunReceiptsForRun } from "@/hooks/sandbox/use-sandbox-run-receipts"
import type { SandboxRunReceiptRow } from "@/lib/db/sandbox-run-receipts"
import {
  receiptLimit,
  type SandboxReading,
  type SandboxRunReceipt,
} from "@/lib/sandbox/run-receipt"

const UNMEASURED_REASONS = new Set(["shared_runtime", "no_samples", "not_reported"])
const WAIT_DIMENSIONS = new Set([
  "cpuMillis",
  "memoryMib",
  "ephemeralStorageMib",
  "volumeMib",
  "instances",
])

interface ReceiptText {
  exit: string
  detail?: string
  memory: string
  cpu: string
  wait?: string
  waitBand?: string
  start: string
  limits: string[]
  recovery: string[]
}

/** Every line a receipt says, grouped as the run detail shows them. */
export function useSandboxReceiptText(receipt: SandboxRunReceipt | undefined): ReceiptText | null {
  const t = useTranslations("externalAgent.receipt")
  const tDimension = useTranslations("externalAgent.placement.dimension")
  const format = useFormatter()
  if (!receipt) return null
  const seconds = (ms: number) => format.number(ms / 1000, { maximumFractionDigits: 1 })
  const unmeasured = (reason: string) =>
    UNMEASURED_REASONS.has(reason)
      ? t(`unmeasured.${reason as "shared_runtime" | "no_samples" | "not_reported"}`)
      : t("unmeasured.other", { reason })

  const memoryLimit = receiptLimit(receipt, "memoryMib")?.effective
  const memory = (reading: SandboxReading): string => {
    if (reading.source === "unavailable") {
      return t("memory.unavailable", { reason: unmeasured(reading.reason) })
    }
    if (reading.source === "exact") {
      return memoryLimit === undefined
        ? t("memory.exact", { value: reading.value })
        : t("memory.exactOfLimit", { value: reading.value, limit: memoryLimit })
    }
    return memoryLimit === undefined
      ? t("memory.sampled", { value: reading.value, samples: reading.samples })
      : t("memory.sampledOfLimit", {
          value: reading.value,
          limit: memoryLimit,
          samples: reading.samples,
        })
  }
  const cpu = (reading: SandboxReading): string =>
    reading.source === "unavailable"
      ? t("cpu.unavailable", { reason: unmeasured(reading.reason) })
      : reading.source === "exact"
        ? t("cpu.exact", { seconds: seconds(reading.value) })
        : t("cpu.sampled", { seconds: seconds(reading.value), samples: reading.samples })

  const reason = t(`exit.${receipt.exit.reason}`)
  const wait = receipt.wait
  let waitLine: string | undefined
  if (wait) {
    const waited = seconds(wait.queuedMs)
    if (wait.reason === "ledger") {
      waitLine =
        wait.dimension && WAIT_DIMENSIONS.has(wait.dimension)
          ? t("wait.ledger", {
              seconds: waited,
              dimension: tDimension(
                wait.dimension as
                  "cpuMillis" | "memoryMib" | "ephemeralStorageMib" | "volumeMib" | "instances"
              ),
            })
          : t("wait.ledgerAny", { seconds: waited })
    } else {
      waitLine = t(`wait.${wait.reason}`, { seconds: waited })
    }
  }

  return {
    exit:
      receipt.exit.code === undefined ? reason : t("exitCode", { reason, code: receipt.exit.code }),
    ...(receipt.exit.detail ? { detail: t("exitDetail", { detail: receipt.exit.detail }) } : {}),
    memory: memory(receipt.usage.peakMemoryMib),
    cpu: cpu(receipt.usage.cpuMs),
    ...(waitLine ? { wait: waitLine } : {}),
    ...(wait?.band === "person" ? { waitBand: t("wait.person") } : {}),
    start: t(`start.${receipt.start.kind}`, { seconds: seconds(receipt.start.prepareMs) }),
    limits: receipt.limits.flatMap((limit) => {
      const value = limit.effective ?? limit.requested
      if (value === undefined) return []
      const text = t(`limits.${limit.dimension}`, { value })
      return [limit.enforced ? text : t("limits.notEnforced", { limit: text })]
    }),
    recovery: [
      t(`files.${receipt.recovery.files}`),
      t("session"),
      ...(receipt.recovery.processes ? [t("processes")] : []),
    ],
  }
}

/** The few lines the placement badge adds for the agent's last run. */
export function useLastRunLines(receipt: SandboxRunReceipt | undefined): string[] {
  const t = useTranslations("externalAgent.receipt")
  const text = useSandboxReceiptText(receipt)
  if (!text) return []
  return [t("lastRun", { exit: text.exit }), text.memory, ...(text.wait ? [text.wait] : [])]
}

function ReceiptEntry({ row }: { row: SandboxRunReceiptRow }) {
  const t = useTranslations("externalAgent.receipt")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const text = useSandboxReceiptText(row.receipt)
  if (!text) return null
  const groups: [string, string[]][] = [
    [t("detail.exit"), [text.exit, ...(text.detail ? [text.detail] : [])]],
    [t("detail.usage"), [text.memory, text.cpu]],
    [
      t("detail.start"),
      [text.start, ...(text.wait ? [text.wait] : []), ...(text.waitBand ? [text.waitBand] : [])],
    ],
    [t("detail.limits"), text.limits],
    [t("detail.recovery"), text.recovery],
  ]
  return (
    <li className="space-y-1.5 rounded-md border p-2" data-testid="sandbox-run-receipt">
      <p className="text-xs font-medium">
        {row.agentId}
        <span className="ml-2 font-normal text-muted-foreground">
          {t("ended", { when: format.relativeTime(new Date(row.endedAt), now) })}
        </span>
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {groups
          .filter(([, lines]) => lines.length > 0)
          .map(([label, lines]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 space-y-0.5 break-words">
                {lines.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </dd>
            </div>
          ))}
      </dl>
    </li>
  )
}

/**
 * The receipts of every sandbox `runId`'s turn started, for the run detail.
 * Renders nothing for a run that started none.
 */
export function SandboxRunReceipts({ runId }: { runId: string | undefined }) {
  const t = useTranslations("externalAgent.receipt")
  const rows = useSandboxRunReceiptsForRun(runId)
  if (rows.length === 0) return null
  return (
    <section aria-label={t("title")} className="space-y-2 border-t pt-3">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <ul className="space-y-2">
        {rows.map((row) => (
          <ReceiptEntry key={row.id} row={row} />
        ))}
      </ul>
    </section>
  )
}
