"use client"

/**
 * The key of a workflow step. The step keeps a reference in
 * `credentialRefs[slot]`. The key goes from this form to the secret store of the
 * machine that runs the workflow, bound to one site, and never comes back: the
 * form can only tell whether one exists, and for which site.
 */

import { useId, useState } from "react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useWorkflowCredentialStatus } from "@/hooks/workflow/use-workflow-credential-status"
import {
  httpCredentialProblem,
  httpOrigin,
  isHttpCredentialId,
  isHttpCredentialRef,
} from "@/lib/credentials/http-credential"
import { newHttpCredentialId } from "@/lib/credentials/http-credential-store"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { storeWorkflowCredential } from "@/lib/workflow/credentials/credential-gateway"
import { httpCredentialKind } from "@/lib/workflow/credentials/http-auth"
import type { EditorState } from "@/lib/workflow/editor/store"

import { Field } from "./shared"
import { useInspectorExpressionCtx, type InspectorExpressionCtx } from "./shared/inspector-context"

export function bindStepKey(
  { store, currentNodeId }: InspectorExpressionCtx,
  slot: string,
  id: string | undefined
): void {
  const node = store.getState().nodes.find((candidate) => candidate.id === currentNodeId)
  if (!node) return
  const refs = { ...node.data.credentialRefs }
  if (id) refs[slot] = id
  else delete refs[slot]
  store.getState().updateNodeData(currentNodeId, {
    credentialRefs: Object.keys(refs).length > 0 ? refs : undefined,
  })
}

export interface StepKeyFieldProps {
  slot: string
  /** The address the step sends the key to, when the form can tell. */
  url?: string
  /** A username with a password instead of a plain key. */
  basic?: boolean
  /** The key is typed into a page, so it may hold any character a header cannot. */
  typed?: boolean
  title?: string
  hint?: string
  /** What to know before entering a key, shown beside the entry fields. */
  warning?: string
  /** The step also works without a key, so nothing asks for one until the user does. */
  optional?: boolean
}

export function StepKeyField(props: StepKeyFieldProps) {
  const inspector = useInspectorExpressionCtx()
  if (!inspector) return null
  const { slot, title, hint } = props
  const body = <StepKeyBody key={inspector.currentNodeId} {...props} inspector={inspector} />
  if (!title) return body
  return (
    <div className="space-y-1.5" role="group" aria-label={title} data-testid={`step-key-${slot}`}>
      <p className="text-xs font-medium break-words">{title}</p>
      {hint ? <p className="text-[11px] text-muted-foreground">{hint}</p> : null}
      {body}
    </div>
  )
}

function StepKeyBody({
  slot,
  url = "",
  basic = false,
  typed = false,
  optional = false,
  warning,
  inspector,
}: StepKeyFieldProps & { inspector: InspectorExpressionCtx }) {
  const t = useTranslations("workflows.forms.stepKey")
  const reuseId = useId()
  const { store, currentNodeId } = inspector
  const { credentials, bound } = store(
    useShallow((state: EditorState) => ({
      credentials: state.baseWorkflow.credentials,
      bound: state.nodes.find((node) => node.id === currentNodeId)?.data.credentialRefs?.[slot],
    }))
  )
  const kind = httpCredentialKind(basic ? "basic" : "bearer")
  const reusable = Object.values(credentials ?? {}).filter(
    (ref) => isHttpCredentialRef(ref) && ref.kind === kind && ref.id !== bound
  )
  const boundId = isHttpCredentialId(bound) ? bound : undefined
  const { status, refresh } = useWorkflowCredentialStatus(boundId ? [boundId] : [])
  const [entering, setEntering] = useState(false)

  const target = httpOrigin(url)
  const savedOrigin = status.state === "ready" && boundId ? status.origins[boundId] : undefined
  const unbind = () => bindStepKey(inspector, slot, undefined)

  const save = async (value: string, origin: string) => {
    // A key for another site gets its own id: other steps may use this one.
    const id = boundId && (!savedOrigin || savedOrigin === origin) ? boundId : newHttpCredentialId()
    await storeWorkflowCredential(id, { value, origin })
    const { baseWorkflow, setCredentials } = store.getState()
    setCredentials({
      ...baseWorkflow.credentials,
      [id]: { id, name: new URL(origin).host, kind },
    })
    bindStepKey(inspector, slot, id)
    setEntering(false)
  }

  if (status.state === "loading") {
    return <p className="text-[11px] text-muted-foreground">{t("status.checking")}</p>
  }

  if (status.state === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-[11px] text-muted-foreground" role="status">
          {t("status.unknown")}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={refresh}>
          {t("actions.retry")}
        </Button>
      </div>
    )
  }

  if (savedOrigin && !entering) {
    return (
      <div className="space-y-2 rounded-md border p-3" data-testid="step-key-saved">
        <p className="text-xs break-words">{t("status.saved", { origin: savedOrigin })}</p>
        {target && target !== savedOrigin ? (
          <p className="text-[11px] break-words text-destructive" role="alert">
            {t("status.mismatch", { origin: savedOrigin, target })}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setEntering(true)}>
            {t("actions.replace")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={unbind}>
            {t("actions.unbind")}
          </Button>
        </div>
      </div>
    )
  }

  if (optional && !bound && !entering) {
    return (
      <Button type="button" size="sm" variant="outline" onClick={() => setEntering(true)}>
        {t("actions.enter")}
      </Button>
    )
  }

  return (
    <div className="space-y-3 rounded-md border p-3" data-testid="step-key-entry">
      {bound && !savedOrigin ? (
        <div className="space-y-2">
          <p className="text-[11px] break-words text-destructive" role="status">
            {boundId ? t("status.missing") : t("status.foreign", { ref: bound })}
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={unbind}>
            {t("actions.unbind")}
          </Button>
        </div>
      ) : null}
      {warning ? <p className="text-[11px] break-words text-destructive">{warning}</p> : null}
      {reusable.length > 0 ? (
        <Field label={t("reuse.label")} htmlFor={reuseId}>
          <Select
            value=""
            onValueChange={(id) => {
              bindStepKey(inspector, slot, id)
              setEntering(false)
            }}
          >
            <SelectTrigger id={reuseId}>
              <SelectValue placeholder={t("reuse.placeholder")} />
            </SelectTrigger>
            <SelectContent>
              {reusable.map((ref) => (
                <SelectItem key={ref.id} value={ref.id}>
                  {ref.name || ref.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      ) : null}
      <KeyEntry
        basic={basic}
        typed={typed}
        defaultSite={target ?? savedOrigin ?? ""}
        onSave={save}
        onCancel={entering ? () => setEntering(false) : undefined}
      />
    </div>
  )
}

interface KeyEntryProps {
  basic: boolean
  typed: boolean
  defaultSite: string
  onSave: (value: string, origin: string) => Promise<void>
  onCancel?: () => void
}

function KeyEntry({ basic, typed, defaultSite, onSave, onCancel }: KeyEntryProps) {
  const t = useTranslations("workflows.forms.stepKey")
  const id = useId()
  const [username, setUsername] = useState("")
  const [secret, setSecret] = useState("")
  // Undefined until edited, so the site follows the step's URL.
  const [editedSite, setEditedSite] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const site = editedSite ?? defaultSite

  const save = async () => {
    if (basic && (!username.trim() || username.includes(":"))) {
      setMessage(t("errors.username"))
      return
    }
    const origin = httpOrigin(site)
    if (!origin) {
      setMessage(t("errors.site"))
      return
    }
    const value = basic ? `${username.trim()}:${secret}` : typed ? secret : secret.trim()
    // A plain key goes into the header as it is, and a header carries Latin-1 only.
    const unsendable = !basic && !typed && /[^\u0020-\u00ff]/.test(value)
    if (!secret || unsendable || httpCredentialProblem({ value, origin })) {
      setMessage(t(basic || typed ? "errors.password" : "errors.key"))
      return
    }
    setBusy(true)
    setMessage(undefined)
    try {
      await onSave(value, origin)
      setSecret("")
      setUsername("")
    } catch (error) {
      setMessage(
        error instanceof HostConsentRequiredError
          ? t("errors.consent", { code: error.consentCode ?? "—" })
          : t("errors.failed", { message: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {basic ? (
        <Field label={t("key.username")} htmlFor={`${id}-username`} required>
          <Input
            id={`${id}-username`}
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      ) : null}
      <Field label={t(basic ? "key.password" : "key.label")} htmlFor={`${id}-key`} required>
        <Input
          id={`${id}-key`}
          type="password"
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          autoComplete="new-password"
          className="font-mono text-xs"
        />
      </Field>
      <Field label={t("site.label")} htmlFor={`${id}-site`} hint={t("site.hint")} required>
        <Input
          id={`${id}-site`}
          value={site}
          onChange={(event) => setEditedSite(event.target.value)}
          placeholder={t("site.placeholder")}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      {message ? (
        <p className="text-[11px] break-words text-destructive" role="alert">
          {message}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>
          {t(busy ? "actions.saving" : "actions.save")}
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            {t("actions.cancel")}
          </Button>
        ) : null}
      </div>
    </>
  )
}
