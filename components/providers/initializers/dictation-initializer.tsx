"use client"

import dynamic from "next/dynamic"
import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  type DictationTarget,
  type DictationTargetKind,
  finishDictation,
  onDictationShortcut,
  takeDictationShortcut,
} from "@/lib/shortcuts/ipc"
import { toast } from "sonner"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useAccountStore } from "@/stores/account/account-store"
import { resolveChatApp } from "@/lib/reply-copilot/screen/chat-apps"
import { getDictationFocusOwner, isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { writeClipboardText } from "@/lib/tauri/clipboard"

const DictationPanel = dynamic(
  () => import("@/components/chat/composer/dictation-panel").then((m) => m.DictationPanel),
  { ssr: false }
)

interface Session {
  target: DictationTarget | null
  targetKind?: DictationTargetKind
  toggleSignal: number
  error?: "copyFailed" | "targetChanged" | "targetExpired"
}

// The formatter gets a fixed category only. Use the chat copilot catalog
// and exact bundle IDs locally, without guessing from window titles or URLs.
function targetKindFor(target: DictationTarget | null): DictationTargetKind | undefined {
  if (!target) return
  const { app, bundleId } = target
  if (resolveChatApp({ appName: app, bundleId }).id) return "chat"
  switch (bundleId.toLowerCase()) {
    case "com.bytedance.macos.feishu":
    case "com.bytedance.lark":
      return "chat"
    case "com.apple.textedit":
    case "com.apple.notes":
    case "com.apple.iwork.pages":
    case "com.microsoft.word":
      return "document"
    case "com.microsoft.vscode":
    case "com.apple.dt.xcode":
      return "code"
    case "com.apple.mail":
    case "com.microsoft.outlook":
      return "email"
  }
}

function discard(target?: DictationTarget | null) {
  if (target) void finishDictation(target.token, null).catch(() => {})
}

export function DictationInitializer() {
  const revision = useAccountStore((s) => s.accountRevision)
  const unlocked = useAccountStore((s) => s.unlockedAccountId)
  const locked = useAccountStore((s) => s.locked)
  // Remount at the account boundary so no draft or live mic crosses it.
  return locked || !unlocked ? null : <DesktopDictation key={`${unlocked}:${revision}`} />
}

function DesktopDictation() {
  const t = useTranslations("settings.shortcuts.dictation")
  const [session, setSession] = useState<Session | null>(null)
  const current = useRef<Session | null>(null)
  const writing = useRef(false)
  const translate = useRef(t)
  useEffect(() => {
    translate.current = t
  }, [t])

  const expire = useCallback((target: DictationTarget) => {
    const draft = current.current
    if (!draft || draft.target !== target || writing.current) return
    discard(target)
    const next: Session = { ...draft, target: null, error: "targetExpired" }
    current.current = next
    setSession(next)
  }, [])
  const target = session?.target
  useEffect(() => {
    if (!target) return
    const timer = setTimeout(() => expire(target), Math.max(0, target.expiresAtMs - Date.now()))
    return () => clearTimeout(timer)
  }, [target, expire])

  useEffect(() => {
    let alive = true
    let queue = Promise.resolve()
    const owner = useAccountStore.getState()
    function active() {
      const account = useAccountStore.getState()
      return (
        alive &&
        !account.locked &&
        account.unlockedAccountId === owner.unlockedAccountId &&
        account.accountRevision === owner.accountRevision
      )
    }

    async function toggle() {
      if (!active() || writing.current) return
      const before = current.current
      // Never cover another pane's stop button with a disabled modal. A
      // second shortcut in an existing panel must still reach its own mic.
      const busy = () => !before && (isLiveVoiceFocusActive() || getDictationFocusOwner() !== null)
      const blocked = busy()
      // A renderer event alone must not start a microphone. Native code
      // consumes one recent OS press, and captures a target only on open.
      const start = await takeDictationShortcut(!before && !blocked)
      if (!start) return
      if (!active() || current.current !== before || writing.current) {
        discard(start.target)
        return
      }
      const shown = !blocked && !busy() && (await showMainWindow({ checked: true }))
      if (!shown || busy() || !active() || current.current !== before || writing.current) {
        discard(start.target)
        if ((!shown || busy()) && active()) toast.error(translate.current("unavailable"))
        return
      }
      const next = before
        ? { ...before, toggleSignal: before.toggleSignal + 1 }
        : { target: start.target, targetKind: targetKindFor(start.target), toggleSignal: 1 }
      current.current = next
      setSession(next)
    }
    const failed = () => {
      if (active()) toast.error(translate.current("unavailable"))
    }
    const off = onDictationShortcut(() => {
      queue = queue.then(toggle).catch(failed)
      return queue
    })
    return () => {
      alive = false
      off()
      discard(current.current?.target)
      current.current = null
    }
  }, [])

  function dismiss() {
    if (writing.current) return
    discard(current.current?.target)
    current.current = null
    setSession(null)
  }

  async function deliver(text: string) {
    const draft = current.current
    if (!draft || writing.current || !text.trim() || useAccountStore.getState().locked) return
    // A suspended WebView can resume before its expiry timer runs.
    if (draft.target && Date.now() >= draft.target.expiresAtMs) {
      expire(draft.target)
      return
    }
    writing.current = true
    let error: Session["error"]
    try {
      if (draft.target) {
        const inserted = await finishDictation(draft.target.token, text)
        if (!inserted) error = "targetChanged"
      } else {
        await writeClipboardText(text)
        if (current.current === draft) toast.success(t("copied"))
      }
    } catch {
      error = draft.target ? "targetChanged" : "copyFailed"
    } finally {
      writing.current = false
    }
    if (current.current !== draft) return
    // On a refusal or ambiguous write keep the edited text in the same
    // mounted panel. Only a second, explicit Copy can change the clipboard.
    const next = error ? { ...draft, target: null, error } : null
    current.current = next
    setSession(next)
  }

  if (!session) return null
  const { targetKind, toggleSignal, error } = session
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss()
      }}
    >
      <DialogContent
        className="gap-3 p-4 sm:max-w-md"
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <DialogHeader className="pr-8">
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>
            {target ? t("target", { app: target.app }) : t("copyOnly")}
          </DialogDescription>
        </DialogHeader>
        <DictationPanel
          targetKind={targetKind}
          toggleSignal={toggleSignal}
          insertLabel={target ? t("insert") : t("copy")}
          onInsert={deliver}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {t(error)}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}
