/**
 * Locale-resolved fixed notices of the personal sink (ADR-0243): the private
 * disclosure card's actions and the content-free notice a withheld or
 * privately sent answer leaves behind.
 *
 * They belong to the personal-sink policy, not to one delivery channel: the
 * Notification Center replaces a withheld record with the same notice the IM
 * channel posts, so both read it from here. A bag rather than next-intl
 * because every caller runs outside a React tree, the precedent of
 * `lib/connectors/scheduled-notice-i18n.ts`, which extends this bag.
 */

export interface PersonalNoticeI18n {
  personalShare: string
  personalKeepPrivate: string
  personalSharedBy: (name: string) => string
  personalKeptPrivate: string
  personalDelivery: (narrowed: boolean) => string
}

const EN: PersonalNoticeI18n = {
  personalShare: "Share to the group",
  personalKeepPrivate: "Keep private",
  personalSharedBy: (name) => `Shared by ${name || "the person"}.`,
  personalKeptPrivate: "Kept private.",
  personalDelivery: (narrowed) =>
    narrowed
      ? "This answer contains a person's private information and was sent to them privately."
      : "This answer contains private information and has been withheld. The person must disclose it before it can be shared.",
}

const ZH: PersonalNoticeI18n = {
  personalShare: "分享到群组",
  personalKeepPrivate: "保持私密",
  personalSharedBy: (name) => `已由${name || "本人"}分享。`,
  personalKeptPrivate: "已保持私密。",
  personalDelivery: (narrowed) =>
    narrowed
      ? "此回答包含个人私密信息，已私下发送给本人。"
      : "此回答包含个人私密信息，已停止发送。须由本人披露后才能分享。",
}

const MAPS: Record<string, PersonalNoticeI18n> = {
  en: EN,
  "en-US": EN,
  "zh-CN": ZH,
  zh: ZH,
  "zh-Hans": ZH,
}

/**
 * Resolve the personal notice bag. Falls back to English for an unrecognized
 * locale so an unknown setting never produces empty text.
 */
export function resolvePersonalNoticeI18n(locale: string | undefined | null): PersonalNoticeI18n {
  if (locale && MAPS[locale]) return MAPS[locale]
  return EN
}
