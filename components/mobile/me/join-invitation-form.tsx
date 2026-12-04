"use client"

/**
 * "Join with an invitation" on the phone (F41).
 *
 * An organization or workspace invitation arrives as a web link
 * (`<origin>/invite?token=…`) the phone app cannot claim for every deployment,
 * so the person pastes it here: the web link, the app link
 * (`cognia://invite?token=…`) or the bare token. Whatever it is lands on
 * `/invite?token=…`, the same page a tapped link opens, which keeps the token
 * until there is a session to redeem it with. Signed in, the sign-in gate
 * redeems it at once; signed out, it asks for a sign-in first. Nothing here
 * talks to a server.
 */

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { ClipboardPasteIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { inviteHref, invitationTokenFrom } from "@/lib/identity/invitation-link"

export interface JoinInvitationFormProps {
  /** Injected for tests; defaults to the platform clipboard (bridged to the native one on a phone). */
  readClipboard?: () => Promise<string>
}

function readPlatformClipboard(): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
    return Promise.reject(new Error("clipboard unavailable"))
  }
  return navigator.clipboard.readText()
}

export function JoinInvitationForm({ readClipboard = readPlatformClipboard }: JoinInvitationFormProps) {
  const t = useTranslations("mobile.me.joinInvitation")
  const router = useRouter()
  const [value, setValue] = useState("")
  const [error, setError] = useState<"invalid" | "pasteFailed" | null>(null)

  const submit = (input: string) => {
    const token = invitationTokenFrom(input)
    if (!token) {
      setError("invalid")
      return
    }
    setError(null)
    router.push(inviteHref(token))
  }

  const paste = async () => {
    try {
      const text = await readClipboard()
      setValue(text)
      // A clipboard that already holds an invitation goes straight on.
      if (invitationTokenFrom(text)) submit(text)
      else setError("invalid")
    } catch {
      setError("pasteFailed")
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      data-testid="join-invitation-form"
      onSubmit={(event) => {
        event.preventDefault()
        submit(value)
      }}
    >
      <p className="text-sm text-muted-foreground">{t("description")}</p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="join-invitation-input">{t("label")}</Label>
        <Input
          id="join-invitation-input"
          value={value}
          onChange={(event) => {
            setValue(event.target.value)
            if (error) setError(null)
          }}
          placeholder={t("placeholder")}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          inputMode="url"
          aria-invalid={error === "invalid" ? true : undefined}
          aria-describedby={error ? "join-invitation-error" : undefined}
          data-testid="join-invitation-input"
        />
        {error ? (
          <p
            id="join-invitation-error"
            role="alert"
            className="text-xs text-destructive"
            data-testid="join-invitation-error"
          >
            {t(error)}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => void paste()}
          data-testid="join-invitation-paste"
        >
          <ClipboardPasteIcon aria-hidden className="size-4" />
          {t("paste")}
        </Button>
        <Button type="submit" disabled={!value.trim()} data-testid="join-invitation-submit">
          {t("submit")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("signInNote")}</p>
    </form>
  )
}
