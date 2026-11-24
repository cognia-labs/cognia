"use client"

/**
 * The vector store controls of the retrieval settings page (ADR-0115 §12.2):
 * the chosen backend's connection fields, the local store's folder and reset,
 * and a save-and-test readiness check. One store serves every retrieval
 * domain (workspace knowledge, knowledge bases, Digital Twins, memory).
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { invoke } from "@tauri-apps/api/core"
import { toast } from "sonner"
import { Loader2Icon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { verifyVectorBackendReadiness } from "@cognia/vector/readiness"
import { deriveRetrievalVectorStoreConfig } from "@/lib/retrieval/vector-store-config"
import type { StorageBackendReadinessState } from "@/lib/storage/persistence/types"
import { revealInExplorer } from "@/lib/tauri/opener"
import { isTauri } from "@/lib/utils"
import type { RetrievalSettings, RetrievalStorageConfig } from "@/types/retrieval/settings"

export interface VectorBackendFieldsProps {
  storage: RetrievalStorageConfig
  onPatch: (patch: Partial<RetrievalStorageConfig>) => void
}

/** The connection fields of the selected backend. */
export function VectorBackendFields({ storage, onPatch }: VectorBackendFieldsProps) {
  const t = useTranslations("retrieval.settings.vectorStore")
  const backend = storage.vectorBackend
  if (backend === "qdrant") {
    const qdrant = storage.qdrant ?? { url: "" }
    return (
      <div className="grid gap-3 @md/settings-stack:grid-cols-2">
        <Field
          id="retrieval-qdrant-url"
          label={t("url")}
          value={qdrant.url}
          onChange={(v) => onPatch({ qdrant: { ...qdrant, url: v } })}
        />
        <Field
          id="retrieval-qdrant-key"
          label={t("apiKeyOptional")}
          secret
          value={qdrant.apiKey ?? ""}
          onChange={(v) => onPatch({ qdrant: { ...qdrant, apiKey: v || undefined } })}
        />
      </div>
    )
  }
  if (backend === "pinecone") {
    const pinecone = storage.pinecone ?? { apiKey: "", indexName: "" }
    return (
      <div className="grid gap-3 @md/settings-stack:grid-cols-2">
        <Field
          id="retrieval-pinecone-key"
          label={t("apiKey")}
          secret
          value={pinecone.apiKey}
          onChange={(v) => onPatch({ pinecone: { ...pinecone, apiKey: v } })}
        />
        <Field
          id="retrieval-pinecone-index"
          label={t("indexName")}
          value={pinecone.indexName}
          onChange={(v) => onPatch({ pinecone: { ...pinecone, indexName: v } })}
        />
        <Field
          id="retrieval-pinecone-namespace"
          label={t("namespace")}
          value={pinecone.namespace ?? ""}
          onChange={(v) => onPatch({ pinecone: { ...pinecone, namespace: v || undefined } })}
        />
      </div>
    )
  }
  if (backend === "weaviate") {
    const weaviate = storage.weaviate ?? { url: "" }
    return (
      <div className="grid gap-3 @md/settings-stack:grid-cols-2">
        <Field
          id="retrieval-weaviate-url"
          label={t("url")}
          value={weaviate.url}
          onChange={(v) => onPatch({ weaviate: { ...weaviate, url: v } })}
        />
        <Field
          id="retrieval-weaviate-key"
          label={t("apiKeyOptional")}
          secret
          value={weaviate.apiKey ?? ""}
          onChange={(v) => onPatch({ weaviate: { ...weaviate, apiKey: v || undefined } })}
        />
      </div>
    )
  }
  if (backend === "milvus") {
    const milvus = storage.milvus ?? { address: "" }
    return (
      <div className="grid gap-3 @md/settings-stack:grid-cols-2">
        <Field
          id="retrieval-milvus-address"
          label={t("address")}
          value={milvus.address}
          onChange={(v) => onPatch({ milvus: { ...milvus, address: v } })}
        />
        <Field
          id="retrieval-milvus-token"
          label={t("tokenOptional")}
          secret
          value={milvus.token ?? ""}
          onChange={(v) => onPatch({ milvus: { ...milvus, token: v || undefined } })}
        />
      </div>
    )
  }
  if (backend === "chroma") {
    const chroma = storage.chroma ?? { mode: "server" as const }
    // Embedded Chroma is retired: a row persisted under it points at nothing,
    // and the store config is null until a server URL is entered. The mode
    // normalises to "server" on the first edit.
    const retiredEmbedded = chroma.mode === "embedded"
    return (
      <div className="space-y-1">
        {retiredEmbedded ? (
          <p className="text-xs text-destructive" role="status">
            {t("chromaEmbeddedRetired")}
          </p>
        ) : null}
        <Field
          id="retrieval-chroma-url"
          label={t("serverUrl")}
          value={chroma.serverUrl ?? ""}
          onChange={(v) =>
            onPatch({ chroma: { ...chroma, mode: "server", serverUrl: v || undefined } })
          }
        />
        <p className="text-xs text-muted-foreground">{t("chromaServerOnly")}</p>
      </div>
    )
  }
  return <NativeBackendFields />
}

type ReadinessState = StorageBackendReadinessState | null

function stateVariant(state: ReadinessState): "default" | "secondary" | "destructive" | "outline" {
  if (state === "operational") return "default"
  if (state === "reachable" || state === "configured") return "secondary"
  if (state === "unconfigured") return "outline"
  return "destructive"
}

/** The local SQLite store: where it lives, and a guarded reset. */
export function NativeBackendFields() {
  const t = useTranslations("retrieval.settings.vectorStore")

  const handleOpenFolder = async () => {
    if (!isTauri()) return
    try {
      const { appDataDir, join } = await import("@tauri-apps/api/path")
      // The OS file manager highlights vectors.sqlite inside its folder.
      await revealInExplorer(await join(await appDataDir(), "cognia", "vectors.sqlite"))
    } catch {
      // The file appears with the first vector write; until then there is
      // nothing to reveal.
    }
  }

  const handleReset = async () => {
    try {
      await invoke("vector_reset_store")
      toast.success(t("resetSuccess"))
    } catch (err) {
      toast.error(t("resetFailed", { msg: err instanceof Error ? err.message : String(err) }))
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t("nativeDescription")}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => void handleOpenFolder()}>
          {t("openDataFolder")}
        </Button>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="destructive" size="sm">
              {t("resetButton")}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("resetDialogTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t("resetDialogBody")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void handleReset()}>
                {t("confirmReset")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  )
}

export interface VectorBackendReadinessProps {
  settings: RetrievalSettings
  saving: boolean
  /** Saves the form; the check runs only once the save landed. */
  persistSettings: () => Promise<boolean>
}

/** Save the form, then ask the backend whether it is reachable and usable. */
export function VectorBackendReadiness({
  settings,
  saving,
  persistSettings,
}: VectorBackendReadinessProps) {
  const t = useTranslations("retrieval.settings.vectorStore")
  const [testing, setTesting] = useState(false)
  const [state, setState] = useState<ReadinessState>(null)
  const [code, setCode] = useState<string | undefined>(undefined)
  // Reachability needs no embedding key.
  const config = deriveRetrievalVectorStoreConfig(settings, { requireEmbeddingCredentials: false })

  const handleTest = async () => {
    if (!config) return
    setTesting(true)
    setState(null)
    setCode(undefined)
    try {
      if (!(await persistSettings())) return
      const result = await verifyVectorBackendReadiness(config)
      setState(result.state)
      setCode(result.diagnostic?.code)
    } catch {
      setState("degraded")
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="flex flex-col gap-2 @md/settings-stack:flex-row @md/settings-stack:items-center">
      <Button
        variant="outline"
        size="sm"
        className="w-full @md/settings-stack:w-auto"
        onClick={() => void handleTest()}
        disabled={saving || testing || !config}
      >
        {testing ? (
          <>
            <Loader2Icon className="mr-1.5 size-3.5 animate-spin" aria-hidden />
            {t("testing")}
          </>
        ) : (
          t("saveAndTestConnection")
        )}
      </Button>
      {!config ? (
        <p className="text-xs text-muted-foreground">{t("completeVectorConfiguration")}</p>
      ) : null}
      {state !== null ? (
        <Badge
          variant={stateVariant(state)}
          className="w-fit max-w-full break-all"
          data-testid="retrieval-vector-readiness"
        >
          {t(`readiness.${state}`)}
          {code ? ` — ${code}` : ""}
        </Badge>
      ) : null}
    </div>
  )
}

function Field({
  id,
  label,
  value,
  onChange,
  secret = false,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  secret?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={secret ? "password" : "text"}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}
