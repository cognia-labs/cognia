"use client"

/**
 * /lark/shortcut — landing page for Feishu message shortcuts and the
 * `+`-menu import entry (plan 2026-07-24 P5). All flow logic lives in the
 * unit-tested `lib/connectors/adapters/lark/web/intent-client` (launch parsing,
 * JSSDK exchange, submit, poll); this page only sequences the JSSDK
 * bootstrap and renders the terminal outcomes.
 */

import { Suspense, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  ensureLarkShortcutSession,
  parseShortcutLaunch,
  runLarkEntryFlow,
} from "@/lib/connectors/adapters/lark/web/intent-client"
import {
  configureLarkJsSdk,
  getLarkTriggerDetail,
  LarkJsSdkAuthError,
  loadLarkJsSdkScript,
} from "@/lib/connectors/adapters/lark/web/jssdk"
import { buildLarkLoginUrl } from "@/lib/connectors/adapters/lark/web/session"

const KNOWN_ERROR_CODES = new Set([
  "adapter_missing",
  "trigger_missing",
  "trigger_detail_failed",
  "no_messages_selected",
  "membership_denied",
  "membership_check_failed",
  "feature_disabled",
  "forbidden",
  "unbound",
  "session_expired",
  "intent_expired",
  "timeout",
  // `+`-menu branch: the launch query carried no chat context.
  "chat_missing",
])

function normalizeShortcutErrorCode(code: string): string {
  if (code === "principal_unbound") return "unbound"
  if (
    code === "principal_principal_disabled" ||
    code === "principal_tenant_disabled" ||
    code === "principal_cross_account"
  ) {
    return "forbidden"
  }
  if (code === "no_importable_messages") return "no_messages_selected"
  return KNOWN_ERROR_CODES.has(code) ? code : "import_failed"
}

type ViewState =
  | { phase: "preparing" }
  | { phase: "importing" }
  | { phase: "creating" }
  | { phase: "login" }
  | { phase: "done" }
  | { phase: "error"; code: string }

function LarkShortcutInner() {
  const t = useTranslations("larkEntry")
  const router = useRouter()
  const [state, setState] = useState<ViewState>({ phase: "preparing" })
  const startedRef = useRef(false)

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    const run = async () => {
      const search = window.location.search
      const returnTo = `${window.location.pathname}${search}`
      const launch = parseShortcutLaunch(search)

      // Message shortcuts need a valid SSO session BEFORE configuring JSSDK
      // (which calls `/integrations/lark/jssdk/config` with the Bearer token)
      // and BEFORE invoking `tt.getBlockActionSourceDetail` (F03).
      // `+`-menu launches only need chatId + SSO and skip JSSDK completely (F14).
      if (launch.triggerId) {
        const auth = ensureLarkShortcutSession({ search, returnTo })
        if (auth.kind === "login") {
          setState({ phase: "login" })
          window.location.assign(auth.loginUrl)
          return
        }
        if (auth.kind === "error") {
          setState({ phase: "error", code: normalizeShortcutErrorCode(auth.code) })
          return
        }
        try {
          await loadLarkJsSdkScript()
          await configureLarkJsSdk({
            adapterId: auth.adapterId,
            url: `${window.location.origin}${window.location.pathname}${search}`,
          })
        } catch (err) {
          if (err instanceof LarkJsSdkAuthError) {
            const apiBase = (process.env.NEXT_PUBLIC_COGNIA_LARK_API_BASE ?? "")
              .trim()
              .replace(/\/+$/, "")
            setState({ phase: "login" })
            window.location.assign(buildLarkLoginUrl(apiBase, auth.adapterId, returnTo))
            return
          }
          // Continue — getLarkTriggerDetail reports the actionable failure.
        }
      }
      // Both the message shortcut and the `+` menu open this page; only the
      // shortcut carries a trigger code, so the flow is chosen from the
      // launch query rather than from two separate routes.
      setState({ phase: launch.triggerId ? "importing" : "creating" })
      const outcome = await runLarkEntryFlow({
        search,
        returnTo,
        getTriggerDetail: getLarkTriggerDetail,
      })
      if (outcome.kind === "navigate") {
        setState({ phase: "done" })
        const nextParams = new URLSearchParams({ key: outcome.conversationKey })
        if (outcome.sessionId) nextParams.set("sessionId", outcome.sessionId)
        router.replace(`/inbox/c?${nextParams.toString()}`)
        return
      }
      if (outcome.kind === "login") {
        setState({ phase: "login" })
        window.location.assign(outcome.loginUrl)
        return
      }
      setState({
        phase: "error",
        code: normalizeShortcutErrorCode(outcome.code),
      })
    }
    void run()
  }, [router])

  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <div className="w-full max-w-sm space-y-4 text-center" data-testid="lark-shortcut">
        <h1 className="text-lg font-semibold">{t("shortcut.title")}</h1>
        {state.phase === "error" ? (
          <>
            <p className="text-sm text-muted-foreground">{t(`errors.${state.code}`)}</p>
            <Button asChild variant="outline">
              <Link href="/">{t("openWorkbench")}</Link>
            </Button>
          </>
        ) : (
          <p
            className="flex items-center justify-center gap-2 text-sm text-muted-foreground"
            role="status"
          >
            <Loader2 className="size-4 animate-spin" aria-hidden />
            {state.phase === "preparing" && t("shortcut.preparing")}
            {state.phase === "importing" && t("shortcut.importing")}
            {state.phase === "creating" && t("shortcut.creating")}
            {state.phase === "done" && t("shortcut.done")}
            {state.phase === "login" && t("loginRedirect")}
          </p>
        )}
      </div>
    </main>
  )
}

export default function LarkShortcutPage() {
  return (
    <Suspense fallback={null}>
      <LarkShortcutInner />
    </Suspense>
  )
}
