"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { FileTextIcon, FileUpIcon } from "lucide-react"
import { toast } from "sonner"

import { RuntimeSupportNotice } from "@/components/plugins/auth/runtime-support-notice"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import { useExternalServiceRuntimeProfile } from "@/hooks/plugins/use-external-service-runtime-profile"
import {
  isOpenApiSignedIn,
  requiredOpenApiSchemes,
  type OpenApiCredentialChanges,
} from "@/lib/external-services/openapi/credentials"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@/lib/external-services/openapi/document"
import {
  inspectOpenApiDocument,
  installReviewedOpenApi,
  loadOpenApiFromUrl,
  OpenApiImportError,
  withOpenApiServers,
  type OpenApiInspection,
} from "@/lib/external-services/openapi/importer"
import {
  loadOfferedOpenApi,
  type OfferedOpenApi,
} from "@/lib/external-services/openapi/plugin-source"
import {
  applyOpenApiServers,
  reviewedOpenApiOperations,
  startOpenApiReview,
  type OpenApiReview as Review,
} from "@/lib/external-services/openapi/review"
import {
  listOpenApiSignIns,
  type BrokenOpenApiService,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"
import { resolveRuntimeSupport } from "@/lib/external-services/runtime-support"
import { OpenApiReview, type OpenApiServerSettings } from "./openapi-review"
import { OpenApiSignInFields } from "./openapi-sign-in-fields"

type Source =
  | { kind: "url"; url: string }
  | { kind: "file"; name: string; document: string }
  | { kind: "offer"; offer: OfferedOpenApi }

type Step = "source" | "references" | "review" | "sign-in"

/**
 * From a document to a connected API: read it, approve where it refers to,
 * review its servers and operations, and sign in. Nothing is stored before
 * the last step. `replaces` goes through the same steps for a new version.
 */
export function OpenApiImportDialog({
  offer,
  replaces,
  onClose,
  onConnected,
}: {
  offer?: OfferedOpenApi
  replaces?: OpenApiService | BrokenOpenApiService
  onClose: () => void
  /** The API is stored, before the dialog closes. */
  onConnected?: (connectionId: string) => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const tActions = useTranslations("settings.externalServices.actions")
  const describe = useOpenApiError()
  const runtime = useExternalServiceRuntimeProfile()
  const id = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const open = useRef(true)
  const before = replaces?.provider ? replaces : undefined

  const [step, setStep] = useState<Step>("source")
  const [busy, setBusy] = useState<"reading" | "connecting" | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [url, setUrl] = useState(replaces?.row.sourceUrl ?? "")
  const [source, setSource] = useState<Source>()
  const [references, setReferences] = useState<readonly string[]>([])
  const [approved, setApproved] = useState<readonly string[]>(
    replaces?.row.approvedExternalRefOrigins ?? []
  )
  const [name, setName] = useState(replaces?.row.label ?? offer?.definition.label ?? "")
  const [inspection, setInspection] = useState<OpenApiInspection>()
  const [review, setReview] = useState<Review>()
  const [credentials, setCredentials] = useState<OpenApiCredentialChanges>({})
  const [stored, setStored] = useState<Record<string, { username?: string }>>({})

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  const read = async (next: Source, origins: readonly string[]) => {
    setSource(next)
    setBusy("reading")
    setError(null)
    const options = {
      approvedExternalRefOrigins: [...origins],
      serverBaseUrl: replaces?.row.serverBaseUrl,
      serverVariables: replaces?.row.serverVariables,
    }
    try {
      const found =
        next.kind === "offer"
          ? await loadOfferedOpenApi(next.offer, options)
          : next.kind === "url"
            ? await loadOpenApiFromUrl(next.url, options)
            : await inspectOpenApiDocument({
                ...options,
                document: next.document,
                sourceKind: "file",
              })
      const signIns = replaces ? await listOpenApiSignIns(replaces.row.id) : {}
      if (!open.current) return
      setInspection(found)
      setReview(startOpenApiReview(found.provider, before))
      setStored(signIns)
      setName((current) => current || found.provider.title)
      setStep("review")
    } catch (cause) {
      if (!open.current) return
      if (cause instanceof OpenApiImportError && cause.code === "external-origins") {
        setReferences(cause.details)
        setStep("references")
      } else {
        setError(cause)
      }
    } finally {
      if (open.current) setBusy(null)
    }
  }

  const readFile = async (file: File | undefined) => {
    if (!file) return
    try {
      if (file.size > MAX_OPENAPI_DOCUMENT_BYTES) {
        throw new OpenApiImportError("document-too-large", "OpenAPI document exceeds 2 MiB")
      }
      await read({ kind: "file", name: file.name, document: await file.text() }, approved)
    } catch (cause) {
      setError(cause)
    }
  }

  const changeServers = (servers: OpenApiServerSettings) => {
    if (!inspection || !review) return
    setError(null)
    try {
      const next = withOpenApiServers(inspection, servers)
      setInspection(next)
      setReview(applyOpenApiServers(review, next.provider))
    } catch (cause) {
      setError(cause)
    }
  }

  const callable =
    inspection && review ? reviewedOpenApiOperations(inspection.provider, review) : []
  const schemes = inspection
    ? requiredOpenApiSchemes({ ...inspection.provider, operations: callable })
    : []

  const connect = async () => {
    if (!inspection || !review) return
    setBusy("connecting")
    setError(null)
    try {
      const { row, connection } = await installReviewedOpenApi({
        inspection,
        label: name,
        runtimeTargetId: "local",
        ...review,
        credentials,
        ...(offer
          ? {
              pluginId: offer.pluginId,
              serviceId: offer.serviceId,
              providerId: offer.providerId,
            }
          : {}),
        ...(replaces ? { replaces: { row: replaces.row, connection: replaces.connection } } : {}),
      })
      toast.success(
        t(
          connection.status === "needs-auth"
            ? "import.connectedNoSignIn"
            : replaces
              ? "import.updated"
              : "import.connected",
          { name: row.label }
        )
      )
      onConnected?.(connection.id)
      onClose()
    } catch (cause) {
      setError(cause)
      setBusy(null)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (step === "source") {
      void read(offer ? { kind: "offer", offer } : { kind: "url", url: url.trim() }, approved)
    } else if (step === "references" && source) {
      const origins = [...new Set([...approved, ...references])]
      setApproved(origins)
      void read(source, origins)
    } else if (step === "review" && schemes.length > 0) {
      setError(null)
      setStep("sign-in")
    } else void connect()
  }

  const signedIn =
    inspection !== undefined &&
    isOpenApiSignedIn(
      { ...inspection.provider, operations: callable },
      Object.fromEntries(
        [
          ...Object.keys(stored),
          ...Object.entries(credentials).flatMap(([key, entry]) =>
            entry?.secret || entry?.username ? [key] : []
          ),
        ].map((key) => [key, { secret: "" }])
      )
    )
  const back = () => {
    setError(null)
    setStep(step === "sign-in" ? "review" : "source")
  }
  const ready =
    step === "source"
      ? offer !== undefined || url.trim() !== ""
      : step !== "review" || (callable.length > 0 && name.trim() !== "")
  const submitLabel = busy
    ? t(`import.${busy}`)
    : step === "source"
      ? t("import.read")
      : step === "references"
        ? t("import.allow")
        : step === "review" && schemes.length > 0
          ? t("import.toSignIn")
          : t(
              step === "sign-in" && !signedIn
                ? "import.connectLater"
                : replaces
                  ? "import.update"
                  : "import.connect"
            )

  return (
    <Dialog open onOpenChange={(next) => !next && busy !== "connecting" && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {replaces
              ? t("import.updateTitle", { name: replaces.row.label })
              : offer
                ? t("import.offerTitle", { name: offer.definition.label })
                : t("import.title")}
          </DialogTitle>
          <DialogDescription>{t(`import.step.${step}`)}</DialogDescription>
        </DialogHeader>
        <form id={id} className="min-w-0 space-y-4" onSubmit={submit}>
          {step === "source" &&
            (offer ? (
              <p className="break-words text-sm">
                {offer.definition.source.type === "url"
                  ? t("import.offerUrl", {
                      plugin: offer.pluginName,
                      url: offer.definition.source.url,
                    })
                  : t("import.offerBundled", { plugin: offer.pluginName })}
              </p>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-url`}>{t("import.url")}</Label>
                  <Input
                    id={`${id}-url`}
                    type="url"
                    value={url}
                    disabled={busy !== null}
                    placeholder="https://api.example.com/openapi.json"
                    aria-describedby={`${id}-url-hint`}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                  <p id={`${id}-url-hint`} className="text-xs text-muted-foreground">
                    {t("import.urlHint")}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy !== null}
                    aria-describedby={`${id}-file-hint`}
                    onClick={() => fileRef.current?.click()}
                  >
                    <FileUpIcon className="mr-2 size-4" />
                    {t("import.file")}
                  </Button>
                  <p id={`${id}-file-hint`} className="text-xs text-muted-foreground">
                    {t("import.fileHint")}
                  </p>
                  <Input
                    ref={fileRef}
                    type="file"
                    accept=".json,.yaml,.yml,application/json,application/yaml"
                    className="hidden"
                    tabIndex={-1}
                    aria-label={t("import.file")}
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      // Choosing the same file again must read it again.
                      event.target.value = ""
                      void readFile(file)
                    }}
                  />
                </div>
              </>
            ))}
          {step === "source" && (
            <RuntimeSupportNotice
              support={resolveRuntimeSupport("network:cross-origin", runtime.local)}
            />
          )}

          {step === "references" && (
            <ul className="space-y-1 rounded-lg border p-3">
              {references.map((origin) => (
                <li key={origin} className="flex min-w-0 items-center gap-2 text-sm">
                  <FileTextIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 break-all font-mono text-xs">{origin}</span>
                </li>
              ))}
            </ul>
          )}

          {step === "review" && inspection && review && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-name`}>{t("import.name")}</Label>
                <Input
                  id={`${id}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <OpenApiReview
                inspection={inspection}
                before={before}
                review={review}
                onReviewChange={setReview}
                onServersChange={changeServers}
              />
            </>
          )}

          {step === "sign-in" && (
            <OpenApiSignInFields
              schemes={schemes}
              stored={stored}
              value={credentials}
              onChange={setCredentials}
              disabled={busy !== null}
            />
          )}

          {error !== null && (
            <p role="alert" className="break-words text-sm text-destructive">
              {describe(error)}
            </p>
          )}
        </form>
        <DialogFooter>
          {step !== "source" && (
            <Button
              type="button"
              variant="ghost"
              className="sm:mr-auto"
              disabled={busy !== null}
              onClick={back}
            >
              {t("import.back")}
            </Button>
          )}
          <Button variant="outline" disabled={busy === "connecting"} onClick={onClose}>
            {tActions("cancel")}
          </Button>
          <Button type="submit" form={id} disabled={busy !== null || !ready}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
