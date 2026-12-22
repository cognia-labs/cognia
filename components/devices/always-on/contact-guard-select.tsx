"use client"

import { useTranslations } from "next-intl"

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { CONTACT_WINDOWS_MS } from "@/lib/scheduler/contact-lease"
import type { ItemContactGuard } from "@cognia/plugin-contract/types/placement/item-owner"

const OFF = "off"

/** Whether, and after how long, a moved task pauses out of contact (ADR-0275). */
export function ContactGuardSelect({
  label,
  host,
  guard,
  disabled,
  onChange,
}: {
  label: string
  host: string
  guard: ItemContactGuard | undefined
  disabled: boolean
  /** `null` turns it off. */
  onChange: (windowMs: number | null) => void
}) {
  const t = useTranslations("devices.alwaysOn.contactGuard")
  const value = guard && guard.state !== "clearing" ? String(guard.windowMs) : OFF
  return (
    <div className="basis-full space-y-1 text-xs text-muted-foreground">
      <div className="flex items-center gap-2">
        <span>{t("label")}</span>
        <NativeSelect
          size="sm"
          value={value}
          disabled={disabled}
          aria-label={t("aria", { label, host })}
          wrapperClassName="w-44"
          onChange={(event) =>
            onChange(event.target.value === OFF ? null : Number(event.target.value))
          }
        >
          <NativeSelectOption value={OFF}>{t("off")}</NativeSelectOption>
          {CONTACT_WINDOWS_MS.map((windowMs) => (
            <NativeSelectOption key={windowMs} value={String(windowMs)}>
              {t("after", { hours: windowMs / 3_600_000 })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      {guard && guard.state !== "active" ? <p>{t("pending", { host })}</p> : null}
      {value !== OFF ? <p>{t("hint")}</p> : null}
    </div>
  )
}
