/**
 * Inline API-key prompt shown when a key-required provider is picked from
 * `/provider` with no stored credential. A focused, single-field secret input:
 * the key is masked by default (Ctrl+R reveals it) so it never lingers in the
 * terminal scrollback, and Enter persists it before the picked provider is
 * switched in. Controlled — the reducer owns `value`/`reveal`/`error`, so the
 * component stays a pure presenter (same contract as {@link SelectList}).
 */
import React from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"

import { handleSingleLineTextKey, pasteSingleLineText } from "../../input/use-text-input-keys"
import { useScreenReader } from "../../render/context"
import { useTheme } from "../../theme/context"

export interface ProviderKeyOverlayProps {
  providerName: string
  /** Which credential is being collected — labels the field ("API key" vs "token"). */
  credentialKind: "apiKey" | "authToken"
  value: string
  /** The field contains a stored credential being inspected or replaced. */
  existing?: boolean
  /** Show the raw key instead of the masked bullets. */
  reveal: boolean
  /** Where the user obtains a key, when the catalog knows (shown as a hint). */
  keyUrl?: string
  error?: string
  onInput: (value: string) => void
  onToggleReveal: () => void
  /** Clear/delete the stored credential for this provider (`Ctrl+D`, P48). */
  onClear?: () => void
  onSubmit: () => void
  onCancel: () => void
  isActive?: boolean
}

/** Bullet-mask a secret so its length is visible but its contents aren't. */
export function maskSecret(value: string): string {
  return "•".repeat(value.length)
}

export function ProviderKeyOverlay({
  providerName,
  credentialKind,
  value,
  existing = false,
  reveal,
  keyUrl,
  error,
  onInput,
  onToggleReveal,
  onClear,
  onSubmit,
  onCancel,
  isActive = true,
}: ProviderKeyOverlayProps) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const label = credentialKind === "authToken" ? "token" : "API key"

  useModalInput(
    (input, key) => {
      if (key.escape) return onCancel()
      if (key.return) return onSubmit()
      if (key.ctrl && (input === "r" || input === "R")) return onToggleReveal()
      // Ctrl+D clears/deletes an existing stored credential.
      if (existing && onClear && key.ctrl && (input === "d" || input === "D")) return onClear()
      handleSingleLineTextKey(input, key, value, { onChange: onInput })
    },
    {
      isActive,
      // A pasted key usually ends in a line break; it must not submit early.
      onPaste: (text) => void pasteSingleLineText(text, value, { onChange: onInput }),
    }
  )

  const shown = value.length === 0 ? "" : reveal ? value : maskSecret(value)

  return (
    <Box
      flexDirection="column"
      borderStyle={screenReader ? undefined : "round"}
      borderColor={theme.border}
      paddingX={1}
    >
      <Text bold color={theme.accent} wrap="truncate-end">
        {`${existing ? "Manage" : "Add"} ${label} for ${providerName}`}
      </Text>
      <Text wrap="truncate-start">
        {"❯ "}
        {shown.length > 0 ? (
          <Text>{shown}</Text>
        ) : (
          <Text dimColor>{`paste your ${providerName} ${label}`}</Text>
        )}
        {isActive ? <Text color={theme.accent}>▏</Text> : null}
      </Text>
      {keyUrl ? (
        <Text color={theme.muted} dimColor wrap="truncate-end">
          {`Get one at ${keyUrl}`}
        </Text>
      ) : null}
      {error ? (
        <Text color={theme.danger} wrap="truncate-end">
          {error}
        </Text>
      ) : null}
      <Text color={theme.muted} dimColor wrap="truncate-end">
        {`Enter save${existing ? " & switch" : ""} · Ctrl+R ${reveal ? "hide" : "reveal"}${existing ? " · Ctrl+U replace" : ""}${existing && onClear ? " · Ctrl+D remove" : ""} · Esc back`}
      </Text>
    </Box>
  )
}
