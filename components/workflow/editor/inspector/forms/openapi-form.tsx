"use client"

/**
 * Config form of the imported-API steps (`action.openapi.read` and
 * `action.openapi.write`). Each offers only the operations its step may run;
 * one that workflows were not allowed to make yet is offered too, with where to
 * allow it, so an author is not left looking for it.
 */

import { useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import { Textarea } from "@/components/ui/textarea"
import { usePort } from "@/hooks/modules/use-port"
import type {
  OpenApiDirectoryEntry,
  OpenApiDirectoryOperation,
} from "@/types/modules/ports/openapi-directory"
import { PiiGateField, type ConfigProps } from "./form-support"
import { Field, FieldGroup, patchParam, readString } from "./shared"
import { EntityPicker } from "./shared/entity-picker"

const NO_APIS: readonly OpenApiDirectoryEntry[] = []
const noSubscription = () => () => {}

/** `path (id), query (page, size)`: the groups of the input with their names. */
function describeArguments(operation: OpenApiDirectoryOperation): string {
  return Object.entries(operation.arguments)
    .map(([group, names]) => (names.length > 0 ? `${group} (${names.join(", ")})` : group))
    .join(", ")
}

function OpenApiCallConfig({
  params,
  onChange,
  offers,
}: ConfigProps & { offers: (operation: OpenApiDirectoryOperation) => boolean }) {
  const t = useTranslations("workflows.forms.openapi")
  const directory = usePort("openapi-directory")
  const apis = useSyncExternalStore(
    directory ? directory.subscribe : noSubscription,
    directory ? directory.list : () => NO_APIS,
    () => NO_APIS
  )
  const connectionId = readString(params, "connectionId")
  const operationId = readString(params, "operationId")
  const operations = (
    apis.find((api) => api.connectionId === connectionId)?.operations ?? []
  ).filter(offers)
  const selected = operations.find((operation) => operation.operationId === operationId)
  const fields = selected ? describeArguments(selected) : ""

  // The text as typed, for as long as it is what the stored value was read from.
  const [edited, setEdited] = useState<{ args: unknown; text: string }>()
  const argsText =
    edited && edited.args === params.args
      ? edited.text
      : typeof params.args === "string"
        ? params.args
        : JSON.stringify(params.args ?? {}, null, 2)

  return (
    <FieldGroup>
      <Field label={t("connectionId.label")} htmlFor="oa-api" name="connectionId" required>
        <EntityPicker
          id="oa-api"
          value={connectionId}
          onChange={(value) => {
            const next = patchParam(params, "connectionId", value)
            const picked = apis.find((api) => api.connectionId === value)
            const has = picked?.operations.some((entry) => entry.operationId === operationId)
            onChange(picked && !has ? patchParam(next, "operationId", "") : next)
          }}
          options={apis.map((api) => ({ value: api.connectionId, label: api.label }))}
          placeholder={apis.length > 0 ? t("connectionId.placeholder") : t("connectionId.empty")}
          allowExpression
        />
      </Field>
      <Field
        label={t("operationId.label")}
        htmlFor="oa-operation"
        name="operationId"
        hint={selected && !selected.allowed ? t("operationId.notAllowed") : undefined}
        required
      >
        <EntityPicker
          id="oa-operation"
          value={operationId}
          onChange={(value) => onChange(patchParam(params, "operationId", value))}
          options={operations.map((operation) => ({
            value: operation.operationId,
            label: operation.label,
          }))}
          placeholder={
            !connectionId
              ? t("operationId.noApi")
              : operations.length > 0
                ? t("operationId.placeholder")
                : t("operationId.empty")
          }
          allowExpression
        />
      </Field>
      <Field
        label={t("args.label")}
        htmlFor="oa-args"
        name="args"
        hint={fields ? t("args.fields", { fields }) : t("args.hint")}
      >
        <Textarea
          id="oa-args"
          value={argsText}
          onChange={(event) => {
            const text = event.target.value
            let args: unknown = text
            try {
              args = JSON.parse(text)
            } catch {
              // Not JSON yet, or JSON once its expressions are filled in.
            }
            setEdited({ args, text })
            onChange(patchParam(params, "args", args))
          }}
          rows={5}
          className="font-mono text-xs"
        />
      </Field>
      <PiiGateField
        id="oa-pii"
        value={readString(params, "piiGate", "block")}
        params={params}
        onChange={onChange}
        t={t}
      />
    </FieldGroup>
  )
}

const reads = (operation: OpenApiDirectoryOperation) => operation.risk === "read"
const changes = (operation: OpenApiDirectoryOperation) => operation.risk !== "read"

export function OpenApiReadConfig(props: ConfigProps) {
  return <OpenApiCallConfig {...props} offers={reads} />
}

export function OpenApiWriteConfig(props: ConfigProps) {
  return <OpenApiCallConfig {...props} offers={changes} />
}
