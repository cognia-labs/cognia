"use client"

import { useTranslations } from "next-intl"

import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  validateBedrockConnectionSettings,
  type BedrockAuthMode,
  type BedrockConnectionSettings,
} from "@cognia/provider-types"
import { DraftInput } from "./draft-input"

/** What Bedrock runs on until something is chosen. */
export const DEFAULT_BEDROCK_SETTINGS: BedrockConnectionSettings = {
  authMode: "default-chain",
  region: "us-east-1",
}

interface BedrockSettingsFieldsProps {
  value: BedrockConnectionSettings
  /** The edited fields. The owner merges them into the row as it is then. */
  onChange: (patch: Partial<BedrockConnectionSettings>) => void
}

export function BedrockSettingsFields({ value, onChange }: BedrockSettingsFieldsProps) {
  const t = useTranslations("providers")
  const validation = validateBedrockConnectionSettings(value)
  const issueFields = new Set(validation.issues.map((issue) => issue.field))

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="bedrock-auth-mode">{t("configTab.bedrockAuthMode")}</Label>
        <Select
          value={value.authMode}
          onValueChange={(mode) => onChange({ authMode: mode as BedrockAuthMode })}
        >
          <SelectTrigger id="bedrock-auth-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="api-key">{t("configTab.bedrockAuthApiKey")}</SelectItem>
            <SelectItem value="iam">{t("configTab.bedrockAuthIam")}</SelectItem>
            <SelectItem value="default-chain">{t("configTab.bedrockAuthDefaultChain")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{t("configTab.bedrockAuthHint")}</p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="bedrock-region">{t("configTab.bedrockRegion")}</Label>
        <DraftInput
          id="bedrock-region"
          identity="bedrock-region"
          value={value.region ?? ""}
          onCommit={(region) => onChange({ region })}
          placeholder={t("configTab.bedrockRegionPlaceholder")}
          aria-invalid={issueFields.has("region")}
        />
        {issueFields.has("region") && (
          <p className="text-xs text-destructive">{t("configTab.bedrockRegionRequired")}</p>
        )}
      </div>

      {value.authMode === "api-key" && (
        <div className="space-y-2">
          <Label htmlFor="bedrock-api-key">{t("configTab.bedrockApiKey")}</Label>
          <DraftInput
            id="bedrock-api-key"
            identity="bedrock-api-key"
            type="password"
            autoComplete="new-password"
            value={value.apiKey ?? ""}
            onCommit={(apiKey) => onChange({ apiKey })}
            aria-invalid={issueFields.has("apiKey")}
          />
          {issueFields.has("apiKey") && (
            <p className="text-xs text-destructive">{t("configTab.bedrockApiKeyRequired")}</p>
          )}
        </div>
      )}

      {value.authMode === "iam" && (
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="bedrock-access-key-id">{t("configTab.bedrockAccessKeyId")}</Label>
            <DraftInput
              id="bedrock-access-key-id"
              identity="bedrock-access-key-id"
              value={value.accessKeyId ?? ""}
              onCommit={(accessKeyId) => onChange({ accessKeyId })}
              aria-invalid={issueFields.has("accessKeyId")}
              autoComplete="off"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bedrock-secret-access-key">
              {t("configTab.bedrockSecretAccessKey")}
            </Label>
            <DraftInput
              id="bedrock-secret-access-key"
              identity="bedrock-secret-access-key"
              type="password"
              value={value.secretAccessKey ?? ""}
              onCommit={(secretAccessKey) => onChange({ secretAccessKey })}
              aria-invalid={issueFields.has("secretAccessKey")}
              autoComplete="new-password"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bedrock-session-token">{t("configTab.bedrockSessionToken")}</Label>
            <DraftInput
              id="bedrock-session-token"
              identity="bedrock-session-token"
              type="password"
              value={value.sessionToken ?? ""}
              onCommit={(sessionToken) => onChange({ sessionToken })}
              autoComplete="new-password"
            />
          </div>
        </div>
      )}

      {value.authMode === "default-chain" && (
        <div className="space-y-4">
          <p className="text-xs text-muted-foreground">{t("configTab.bedrockDefaultChainHint")}</p>
          <div className="space-y-2">
            <Label htmlFor="bedrock-profile">{t("configTab.bedrockProfile")}</Label>
            <DraftInput
              id="bedrock-profile"
              identity="bedrock-profile"
              value={value.profile ?? ""}
              onCommit={(profile) => onChange({ profile })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bedrock-role-arn">{t("configTab.bedrockRoleArn")}</Label>
            <DraftInput
              id="bedrock-role-arn"
              identity="bedrock-role-arn"
              value={value.roleArn ?? ""}
              onCommit={(roleArn) => onChange({ roleArn })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bedrock-role-session-name">
              {t("configTab.bedrockRoleSessionName")}
            </Label>
            <DraftInput
              id="bedrock-role-session-name"
              identity="bedrock-role-session-name"
              value={value.roleSessionName ?? ""}
              onCommit={(roleSessionName) => onChange({ roleSessionName })}
            />
          </div>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="bedrock-base-url">{t("configTab.bedrockBaseURL")}</Label>
        <DraftInput
          id="bedrock-base-url"
          identity="bedrock-base-url"
          value={value.baseURL ?? ""}
          onCommit={(baseURL) => onChange({ baseURL })}
          placeholder={t("configTab.bedrockBaseURLPlaceholder")}
        />
      </div>
    </div>
  )
}
