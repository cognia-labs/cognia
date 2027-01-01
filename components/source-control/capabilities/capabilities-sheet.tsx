"use client"

import { useTranslations } from "next-intl"
import { MonitorIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { useHandoff } from "@/hooks/git/use-handoff"
import type { SourceControlSurface } from "@/lib/git/capabilities"
import { CapabilityList } from "./capability-list"

interface CapabilitiesSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  layout: SourceControlSurface["layout"]
}

/** What a device that is connected to another machine can do with its repositories. */
export function CapabilitiesSheet({ open, onOpenChange, layout }: CapabilitiesSheetProps) {
  const t = useTranslations("sourceControl")
  const handoff = useHandoff()
  const close = () => onOpenChange(false)
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-full flex-col sm:max-w-md"
        data-testid="capabilities-sheet"
      >
        <SheetHeader>
          <SheetTitle>{t("capabilities.title")}</SheetTitle>
          <SheetDescription>{t("capabilities.description")}</SheetDescription>
        </SheetHeader>
        {handoff.available ? (
          <div className="px-4">
            <Button
              className="w-full pointer-coarse:h-11"
              disabled={handoff.sending}
              onClick={() => void handoff.offer().then(close)}
              data-testid="handoff-offer"
            >
              {handoff.sending ? (
                <Spinner className="size-4" />
              ) : (
                <MonitorIcon className="size-4" />
              )}
              {t("handoff.offer")}
            </Button>
            <p className="mt-1.5 text-xs text-muted-foreground">{t("handoff.offerDetail")}</p>
          </div>
        ) : null}
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-6">
            <CapabilityList surface={{ layout, place: "host" }} onHandedOff={close} />
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  )
}
