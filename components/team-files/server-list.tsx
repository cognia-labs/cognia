"use client"

import type { ReactNode } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { CloudOffIcon, RotateCwIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { ServerRead } from "@/hooks/team-files/use-server-read"
import { cn } from "@/lib/utils"

/** A list from the server: loading, failed with Retry, or its rows (marked when out of date). */
export function ServerList<T>({
  read,
  testId,
  emptyText,
  signedOut,
  codeText,
  children,
}: {
  read: ServerRead<T[]>
  testId: string
  emptyText: string
  signedOut: boolean
  codeText: (code: string) => string
  children: (items: T[]) => ReactNode
}) {
  const t = useTranslations("teamFiles")
  const format = useFormatter()
  const error = signedOut ? "team_files_signed_out" : read.error
  return (
    <>
      {error ? (
        <Alert
          variant={read.value ? "default" : "destructive"}
          data-testid={`${testId}-${read.value ? "stale" : "error"}`}
        >
          <CloudOffIcon aria-hidden />
          <AlertTitle>
            {read.value && read.loadedAt !== undefined
              ? t("access.listStale", {
                  time: format.dateTime(read.loadedAt, { timeStyle: "short" }),
                })
              : t("access.listFailed")}
          </AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{codeText(error)}</span>
            {signedOut ? null : (
              <Button
                size="sm"
                variant="outline"
                className="text-foreground"
                disabled={read.pending}
                onClick={read.reload}
                data-testid={`${testId}-retry`}
              >
                <RotateCwIcon className={cn(read.pending && "animate-spin")} aria-hidden />
                {t("access.listRetry")}
              </Button>
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {read.value === undefined ? (
        error ? null : (
          <p className="text-sm text-muted-foreground" data-testid={`${testId}-loading`}>
            {t("places.loading")}
          </p>
        )
      ) : read.value.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid={`${testId}-empty`}>
          {emptyText}
        </p>
      ) : (
        children(read.value)
      )}
    </>
  )
}
