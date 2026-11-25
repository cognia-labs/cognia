"use client"

/**
 * Inspector form for `retrieval.search` (ADR-0115 §12, D30): which domains a
 * step searches, and what each one reaches. Knowledge bases and the twin are
 * picked here; workspace knowledge and code are the run's own workspace, with
 * an optional folder id for a workspace that has several.
 */

import { useTranslations } from "next-intl"

import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Surface } from "@/components/surface/surface"
import { Field, FieldGroup, FieldRow, patchParam, readNumber, readString } from "./shared"
import { KnowledgeBaseMultiPicker, TwinPicker } from "./shared/entity-picker"
import type { ConfigProps } from "./form-support"

export const RETRIEVAL_SEARCH_FORM_DOMAINS = ["project", "kb", "twin", "code"] as const
type Domain = (typeof RETRIEVAL_SEARCH_FORM_DOMAINS)[number]

function readStrings(params: Record<string, unknown>, key: string): string[] {
  const value = params[key]
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []
}

export function RetrievalSearchConfig({ params, onChange }: ConfigProps) {
  const t = useTranslations("workflows.forms.retrievalSearch")
  const query = readString(params, "query")
  const domains = readStrings(params, "domains") as Domain[]
  const knowledgeBaseIds = readStrings(params, "knowledgeBaseIds")
  const twinId = readString(params, "twinId")
  const rootId = readString(params, "rootId")
  const topK = readNumber(params, "topK", 8)
  const tokenBudget = readNumber(params, "tokenBudget", 4000)
  const toggle = (domain: Domain) =>
    onChange(
      patchParam(
        params,
        "domains",
        domains.includes(domain)
          ? domains.filter((candidate) => candidate !== domain)
          : RETRIEVAL_SEARCH_FORM_DOMAINS.filter(
              (candidate) => candidate === domain || domains.includes(candidate)
            )
      )
    )
  return (
    <FieldGroup>
      <Field
        label={t("query.label")}
        htmlFor="rs-query"
        hint={t("query.hint")}
        name="query"
        required
      >
        <Textarea
          id="rs-query"
          value={query}
          onChange={(e) => onChange(patchParam(params, "query", e.target.value))}
          rows={3}
          placeholder={t("query.placeholder")}
        />
      </Field>
      <Field label={t("domains.label")} hint={t("domains.hint")} name="domains" required>
        <FieldRow className="gap-2">
          {RETRIEVAL_SEARCH_FORM_DOMAINS.map((domain) => (
            <Surface
              key={domain}
              layer="raised"
              radius="control"
              className="flex items-center gap-2 border px-2 py-1.5 text-sm hover:brightness-105"
            >
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={domains.includes(domain)}
                  onCheckedChange={() => toggle(domain)}
                  data-testid={`rs-domain-${domain}`}
                />
                <span>{t(`domains.options.${domain}`)}</span>
              </label>
            </Surface>
          ))}
        </FieldRow>
      </Field>
      {domains.includes("kb") ? (
        <Field
          label={t("knowledgeBaseIds.label")}
          htmlFor="rs-kb"
          hint={t("knowledgeBaseIds.hint")}
          name="knowledgeBaseIds"
          required
        >
          <KnowledgeBaseMultiPicker
            id="rs-kb"
            value={knowledgeBaseIds}
            onChange={(next) => onChange(patchParam(params, "knowledgeBaseIds", next))}
          />
        </Field>
      ) : null}
      {domains.includes("twin") ? (
        <Field
          label={t("twinId.label")}
          htmlFor="rs-twin"
          hint={t("twinId.hint")}
          name="twinId"
          required
        >
          <TwinPicker
            id="rs-twin"
            value={twinId}
            onChange={(next) => onChange(patchParam(params, "twinId", next))}
          />
        </Field>
      ) : null}
      {domains.includes("code") ? (
        <Field label={t("rootId.label")} htmlFor="rs-root" hint={t("rootId.hint")} name="rootId">
          <Input
            id="rs-root"
            value={rootId}
            onChange={(e) => onChange(patchParam(params, "rootId", e.target.value || undefined))}
            placeholder={t("rootId.placeholder")}
          />
        </Field>
      ) : null}
      <Field label={t("topK.label")} htmlFor="rs-topk" hint={t("topK.hint")} name="topK">
        <Input
          id="rs-topk"
          type="number"
          min={1}
          max={50}
          value={topK}
          onChange={(e) => onChange(patchParam(params, "topK", Number(e.target.value)))}
        />
      </Field>
      <Field
        label={t("tokenBudget.label")}
        htmlFor="rs-budget"
        hint={t("tokenBudget.hint")}
        name="tokenBudget"
      >
        <Input
          id="rs-budget"
          type="number"
          min={1}
          max={100000}
          value={tokenBudget}
          onChange={(e) => onChange(patchParam(params, "tokenBudget", Number(e.target.value)))}
        />
      </Field>
    </FieldGroup>
  )
}
