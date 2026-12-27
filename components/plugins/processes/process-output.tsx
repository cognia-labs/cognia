"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { Terminal, TerminalContent } from "@/components/ai-elements/terminal"
import { useDocumentHidden } from "@/hooks/use-document-hidden"
import { useProcessReasonText } from "@/hooks/plugins/use-persistent-processes"
import {
  isLiveProcessState,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import { readOutputTail, type OutputTail } from "@/lib/plugin/persistent-processes/output-tail"
import { cn } from "@/lib/utils"

const POLL_MS = 1_000

export interface ProcessOutputProps {
  record: PersistentProcessRecord
  label: string
  /** Nothing is read while the view is out of sight. */
  visible?: boolean
  className?: string
}

/** The end of the output, followed while the process runs. */
export function ProcessOutput(props: ProcessOutputProps) {
  // Every start writes a log of its own.
  return <Output key={`${props.record.instanceId}/${props.record.jobId ?? ""}`} {...props} />
}

function Output({ record, label, visible = true, className }: ProcessOutputProps) {
  const t = useTranslations("plugins.persistentProcesses")
  const describe = useProcessReasonText()
  const hidden = useDocumentHidden()
  const [tail, setTail] = useState<OutputTail>()
  const [failure, setFailure] = useState<{ error: unknown }>()
  const [atEnd, setAtEnd] = useState(true)
  const current = useRef<OutputTail>(undefined)
  const { instanceId } = record
  const live = isLiveProcessState(record.state)
  const looking = visible && !hidden

  useEffect(() => {
    if (!looking) return
    let over = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = async () => {
      try {
        const next = await readOutputTail(instanceId, current.current)
        if (over) return
        current.current = next
        setTail(next)
        setFailure(undefined)
      } catch (error) {
        if (over) return
        setFailure({ error })
      }
      // Once more after the end, because `live` changes: the last lines.
      if (live) timer = setTimeout(look, POLL_MS)
    }
    void look()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [instanceId, live, looking])

  return (
    <div className={cn("flex min-h-0 flex-col gap-1", className)}>
      {failure ? (
        <p role="alert" className="text-xs text-destructive">
          {t("errors.outputFailed", { error: describe.error(failure.error) })}
        </p>
      ) : null}
      {tail?.cut ? (
        <p className="text-xs text-muted-foreground">{t("output.earlier")}</p>
      ) : null}
      <Terminal output={tail?.text ?? ""} autoScroll={atEnd} className="min-h-0 flex-1">
        <TerminalContent
          role="region"
          tabIndex={0}
          aria-label={t("output.label", { process: label })}
          data-testid="process-output"
          className="max-h-none min-h-0 flex-1 p-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onScroll={({ currentTarget: view }) =>
            setAtEnd(view.scrollHeight - view.scrollTop - view.clientHeight < 24)
          }
        >
          {tail && !tail.text ? <p>{t("output.empty")}</p> : undefined}
        </TerminalContent>
      </Terminal>
    </div>
  )
}
