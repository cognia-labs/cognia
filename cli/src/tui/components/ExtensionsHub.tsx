import React from "react"
import { Box, Text } from "ink"
import { useCliTranslations } from "../i18n"
import { useModalInput } from "../input/input-router"
import { useTheme } from "../theme/context"

const sections = ["tools", "skills", "plugins", "mcp"] as const

/** The active child owns input. The overlay stack restores this header and its focus. */
export function ExtensionsHub({
  index,
  onMove,
  onSelect,
  onCancel,
}: {
  index: number
  onMove: (index: number) => void
  onSelect: (command: string) => void
  onCancel: () => void
}) {
  const t = useCliTranslations("cliUiExtensions")
  const theme = useTheme()
  useModalInput((input, key) => {
    if (key.escape || input === "q") return onCancel()
    if (key.return) return onSelect("/extensions " + sections[index])
    if (key.leftArrow || key.rightArrow || key.tab) {
      const direction = key.leftArrow || (key.tab && key.shift) ? -1 : 1
      onMove((index + direction + sections.length) % sections.length)
    }
  })
  return (
    <Box flexDirection="column">
      <Text bold>{t("title")}</Text>
      <Text>
        {sections.map((section, i) => (
          <Text key={section} bold={index === i} color={index === i ? theme.accent : theme.muted}>
            {i === index ? "[" + t(section) + "] " : " " + t(section) + " "}
          </Text>
        ))}
      </Text>
      <Text>{t(sections[index] + "Hint")}</Text>
      <Text color={theme.muted}>{t("navigation")}</Text>
    </Box>
  )
}
