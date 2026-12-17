/**
 * The one visual vocabulary every Cognia Feishu card is drawn with.
 *
 * Feishu Card JSON 2.0 offers far more than a title and a block of markdown:
 * a header with an icon, a one-line subtitle and suffix tags; columns with
 * background colours; buttons with types, sizes and icons; a `notation` text
 * size. Cards built one by one each picked a little of that, so the bot's
 * command replies, run card, answer and notices looked like four products.
 * They draw from here instead.
 *
 * Every value is from the Card 2.0 reference (open.feishu.cn: Card JSON 2.0
 * structure, header, columns, buttons, rich text, icon and colour enumerations). An
 * icon token Feishu does not know can get a whole card refused, so the tokens
 * used are the named constants in {@link LARK_ICON}, each taken from the
 * published icon list.
 */

/** Header colour templates. */
export type LarkHeaderTemplate =
  | "blue"
  | "wathet"
  | "turquoise"
  | "green"
  | "yellow"
  | "orange"
  | "red"
  | "carmine"
  | "violet"
  | "purple"
  | "indigo"
  | "grey"
  | "default"

/** Standard icon tokens the cards use, all from Feishu's published icon list. */
export const LARK_ICON = {
  bot: "robot_outlined",
  info: "info_outlined",
  warning: "warning_outlined",
  error: "error_filled",
  success: "succeed_filled",
  waiting: "time_outlined",
  history: "history_outlined",
  settings: "setting-inter_filled",
  list: "list-check_outlined",
  folder: "folder_outlined",
  calendar: "calendar-chat_outlined",
  add: "add-chat_outlined",
  switch: "switch_outlined",
  member: "member_outlined",
  approval: "approval_outlined",
  safe: "safe_outlined",
  stop: "stop_outlined",
  pause: "pause_filled",
  resume: "play-round_filled",
  refresh: "refresh_outlined",
  edit: "edit_outlined",
  link: "sharelink_outlined",
  help: "helpdesk_outlined",
  code: "code_outlined",
  todo: "todo_outlined",
  tag: "tag_outlined",
  done: "done_outlined",
  close: "close_outlined",
  down: "down-small-ccm_outlined",
  right: "right_outlined",
  left: "left_outlined",
  thumbsUp: "thumbsup_outlined",
  thumbsDown: "thumbdown_outlined",
  record: "record_outlined",
} as const

export type LarkIcon = (typeof LARK_ICON)[keyof typeof LARK_ICON]

export type LarkCardTone = "info" | "success" | "warning" | "danger" | "neutral"

/** What a tone looks like: header template, icon colour, callout background. */
const TONES: Record<
  LarkCardTone,
  { template: LarkHeaderTemplate; color: string; background: string }
> = {
  info: { template: "wathet", color: "blue", background: "blue-50" },
  success: { template: "green", color: "green", background: "green-50" },
  warning: { template: "orange", color: "orange", background: "orange-50" },
  danger: { template: "red", color: "red", background: "red-50" },
  neutral: { template: "grey", color: "grey", background: "grey-50" },
}

export function larkToneTemplate(tone: LarkCardTone): LarkHeaderTemplate {
  return TONES[tone].template
}

/**
 * Text placed inside a card `markdown` element, shown as typed.
 *
 * Card markdown has no backslash escapes: `\@` renders as a backslash and an
 * at sign. Its documented escape is the HTML entity (`&#42;` for `*`), so
 * every character the markdown or its tags (`<at>`, `<font>`) would read is
 * written that way. `@` is not among them: a card only mentions through an
 * `<at>` tag, which `<` escaping already disarms.
 */
export function escapeLarkCardText(text: string): string {
  return text.replace(/[&<>\\`*_~[\]()#$!|]/g, (char) => `&#${char.charCodeAt(0)};`)
}

/**
 * Disarm Feishu Card JSON 2.0 HTML/XML tags (`<at>`, `<font>`, `<link>`,
 * `<text_tag>`, `<local_datetime>`, `<number_tag>`, `<person>`, `<a>`,
 * `<audio>`, `<raw>`) in untrusted markdown without mangling normal prose.
 */
export function disarmLarkCardTags(text: string): string {
  return text.replace(
    /<(\/?(?:at|font|link|text_tag|local_datetime|number_tag|person|a|audio|raw))\b/gi,
    "<\u200B$1"
  )
}

/**
 * Safe single-line inline code span for Card JSON 2.0 `markdown`.
 * CommonMark does NOT decode HTML entities inside backticks (`&#95;` would
 * render verbatim), so this strips newlines, replaces backticks, and disarms
 * Card 2.0 XML tags without HTML-entity escaping underscores or slashes.
 */
export function larkInlineCode(text: string): string {
  const safe = disarmLarkCardTags(text.replace(/[\r\n]+/g, " ").trim()).replace(/`/g, "'")
  return `\`${safe}\``
}

/**
 * Validate or resolve a card deep link to an `http(s)://` URL. Rejects
 * `javascript:`, `cognia:`, and non-HTTP schemes; resolves leading `/`
 * app-relative paths against `NEXT_PUBLIC_APP_ORIGIN` when configured.
 */
export function resolveLarkWebUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  const trimmed = url.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const origin = (process.env.NEXT_PUBLIC_APP_ORIGIN ?? "").trim().replace(/\/+$/, "")
    if (/^https?:\/\/[^/\s]+$/i.test(origin)) {
      return `${origin}${trimmed}`
    }
  }
  return undefined
}

export interface LarkHeaderTag {
  text: string
  tone?: LarkCardTone
}

export interface LarkCardHeaderInput {
  title: string
  subtitle?: string
  icon?: LarkIcon
  tone?: LarkCardTone
  /** At most three; Feishu drops the rest. */
  tags?: LarkHeaderTag[]
}

/** A header: icon, a title (four lines at most), a one-line subtitle, tags. */
export function larkCardHeader(input: LarkCardHeaderInput): Record<string, unknown> {
  const tone = TONES[input.tone ?? "info"]
  return {
    title: { tag: "plain_text", content: input.title },
    ...(input.subtitle?.trim()
      ? { subtitle: { tag: "plain_text", content: input.subtitle.trim() } }
      : {}),
    ...(input.icon ? { icon: { tag: "standard_icon", token: input.icon, color: tone.color } } : {}),
    ...(input.tags?.length
      ? {
          text_tag_list: input.tags.slice(0, 3).map((tag) => ({
            tag: "text_tag",
            text: { tag: "plain_text", content: tag.text },
            color: tag.tone === "neutral" || !tag.tone ? "neutral" : TONES[tag.tone].color,
          })),
        }
      : {}),
    template: tone.template,
    padding: "12px 16px 12px 16px",
  }
}

/** Body spacing every Cognia card shares. */
export const LARK_CARD_BODY = {
  padding: "12px 16px 16px 16px",
  vertical_spacing: "8px",
} as const

export interface LarkDualColor {
  light_mode: string
  dark_mode: string
}

/**
 * Shared low-glare dual-theme RGBA tokens for Card JSON 2.0 `config.style.color`.
 * Gives editorial surface contrast in both Feishu light and dark appearances.
 */
export const LARK_CARD_STYLE_COLORS: Readonly<Record<string, LarkDualColor>> = {
  "cognia-surface": {
    light_mode: "rgba(247,248,250,1)",
    dark_mode: "rgba(38,42,51,1)",
  },
  "cognia-terminal": {
    light_mode: "rgba(244,246,249,1)",
    dark_mode: "rgba(21,24,30,1)",
  },
  "cognia-accent-soft": {
    light_mode: "rgba(43,102,255,0.09)",
    dark_mode: "rgba(98,147,255,0.16)",
  },
  "cognia-green-soft": {
    light_mode: "rgba(18,128,74,0.10)",
    dark_mode: "rgba(66,204,130,0.15)",
  },
  "cognia-amber-soft": {
    light_mode: "rgba(185,100,0,0.10)",
    dark_mode: "rgba(255,176,76,0.16)",
  },
  "cognia-red-soft": {
    light_mode: "rgba(209,47,47,0.10)",
    dark_mode: "rgba(255,109,109,0.15)",
  },
}

export interface LarkCardInput {
  header?: LarkCardHeaderInput
  elements: Record<string, unknown>[]
  /** Chat-list and notification preview. Defaults to the title. */
  summary?: string
  widthMode?: "default" | "compact" | "fill"
  styleColors?: Readonly<Record<string, LarkDualColor>>
  enableForwardInteraction?: boolean
}

/** A whole Card 2.0 payload in the shared frame. */
export function larkCard(input: LarkCardInput): Record<string, unknown> {
  const summary = input.summary ?? input.header?.title
  const hasStyleColors = input.styleColors && Object.keys(input.styleColors).length > 0
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      ...(input.enableForwardInteraction ? { enable_forward_interaction: true } : {}),
      ...(input.widthMode ? { width_mode: input.widthMode } : {}),
      ...(hasStyleColors ? { style: { color: { ...input.styleColors } } } : {}),
      ...(summary ? { summary: { content: summary } } : {}),
    },
    ...(input.header ? { header: larkCardHeader(input.header) } : {}),
    body: { ...LARK_CARD_BODY, elements: input.elements },
  }
}

/** Body text. `content` is markdown the caller has already escaped. */
export function larkMarkdown(content: string, extra: Record<string, unknown> = {}) {
  return { tag: "markdown", content, ...extra }
}

export interface LarkCollapsiblePanelInput {
  title: string
  expanded: boolean
  elements: Record<string, unknown>[]
  elementId?: string
  borderless?: boolean
  backgroundColor?: string
  headerBackgroundColor?: string
}

/** A compact disclosure whose title is plain text and body accepts card elements. */
export function larkCollapsiblePanel(input: LarkCollapsiblePanelInput): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    ...(input.elementId ? { element_id: input.elementId } : {}),
    expanded: input.expanded,
    ...(input.backgroundColor ? { background_color: input.backgroundColor } : {}),
    header: {
      title: { tag: "plain_text", content: input.title },
      ...(input.headerBackgroundColor ? { background_color: input.headerBackgroundColor } : {}),
      icon: {
        tag: "standard_icon",
        token: LARK_ICON.down,
        color: "grey",
        size: "16px 16px",
      },
      icon_position: "follow_text",
      icon_expanded_angle: -180,
    },
    ...(input.borderless ? {} : { border: { color: "grey", corner_radius: "5px" } }),
    padding: "8px",
    vertical_spacing: "4px",
    elements: input.elements,
  }
}

const STATUS_TAG_COLORS = {
  running: "turquoise",
  completed: "green",
  failed: "red",
  blocked: "orange",
  waiting: "orange",
  pending: "neutral",
  skipped: "neutral",
} as const

/** A short status marker. `label` is raw text, escaped here for card markdown. */
export function larkStatusTag(status: keyof typeof STATUS_TAG_COLORS, label: string): string {
  return `<text_tag color='${STATUS_TAG_COLORS[status]}'>${escapeLarkCardText(label)}</text_tag>`
}

/** Quiet inline metadata. `text` is raw text, escaped here for card markdown. */
export function larkGreyText(text: string): string {
  return `<font color='grey'>${escapeLarkCardText(text)}</font>`
}

/** A small bold heading over a group, with an optional icon. */
export function larkSectionTitle(text: string, icon?: LarkIcon): Record<string, unknown> {
  return {
    tag: "markdown",
    content: `**${escapeLarkCardText(text)}**`,
    ...(icon ? { icon: { tag: "standard_icon", token: icon, color: "grey" } } : {}),
  }
}

/** One quiet grey line: hints, provenance, timings. `content` is escaped markdown. */
export function larkNote(content: string, extra: Record<string, unknown> = {}) {
  return {
    tag: "markdown",
    content: `<font color='grey'>${content}</font>`,
    text_size: "notation",
    ...extra,
  }
}

export interface LarkField {
  label: string
  /** Escaped markdown. */
  value: string
}

/**
 * Key-value pairs as light tiles, two to a row; a narrow screen stacks them.
 * Labels are grey notation, values body text.
 */
export function larkFieldGrid(fields: LarkField[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (let index = 0; index < fields.length; index += 2) {
    const pair = fields.slice(index, index + 2)
    rows.push({
      tag: "column_set",
      flex_mode: "bisect",
      horizontal_spacing: "8px",
      columns: pair.map((field) => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        background_style: "grey-50",
        padding: "8px 12px 8px 12px",
        vertical_spacing: "2px",
        elements: [
          {
            tag: "markdown",
            content: `<font color='grey'>${escapeLarkCardText(field.label)}</font>`,
            text_size: "notation",
          },
          { tag: "markdown", content: field.value || "—" },
        ],
      })),
    })
  }
  return rows
}

/** A tinted block that says one important thing. `content` is escaped markdown. */
export function larkCallout(
  content: string,
  tone: LarkCardTone = "info",
  icon?: LarkIcon
): Record<string, unknown> {
  const style = TONES[tone]
  return {
    tag: "column_set",
    background_style: style.background,
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        padding: "10px 12px 10px 12px",
        elements: [
          {
            tag: "markdown",
            content,
            ...(icon ? { icon: { tag: "standard_icon", token: icon, color: style.color } } : {}),
          },
        ],
      },
    ],
  }
}

export interface LarkButtonInput {
  text: string
  /** Feishu button types. Filled for the one thing the card asks for. */
  type?:
    | "default"
    | "primary"
    | "danger"
    | "text"
    | "primary_text"
    | "danger_text"
    | "primary_filled"
    | "danger_filled"
  icon?: LarkIcon
  size?: "tiny" | "small" | "medium"
  width?: "default" | "fill"
  hoverTips?: string
  confirm?: { title: string; text: string }
  name?: string
  formActionType?: "submit" | "reset"
  behaviors: Record<string, unknown>[]
  extra?: Record<string, unknown>
}

export function larkButton(input: LarkButtonInput): Record<string, unknown> {
  return {
    tag: "button",
    ...(input.name ? { name: input.name } : {}),
    text: { tag: "plain_text", content: input.text },
    type: input.type ?? "default",
    size: input.size ?? "small",
    ...(input.width ? { width: input.width } : {}),
    ...(input.icon ? { icon: { tag: "standard_icon", token: input.icon } } : {}),
    ...(input.hoverTips ? { hover_tips: { tag: "plain_text", content: input.hoverTips } } : {}),
    ...(input.confirm
      ? {
          confirm: {
            title: { tag: "plain_text", content: input.confirm.title },
            text: { tag: "plain_text", content: input.confirm.text },
          },
        }
      : {}),
    ...(input.formActionType ? { form_action_type: input.formActionType } : {}),
    behaviors: input.behaviors,
    ...(input.extra ?? {}),
  }
}

/**
 * Buttons side by side at their own width, left-aligned, wrapping on a
 * narrow screen; never stretched into equal columns with gaps between.
 */
export function larkButtonRow(
  buttons: Record<string, unknown>[],
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "8px",
    ...extra,
    columns: buttons.map((button) => ({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [button],
    })),
  }
}

/** Whether a text is mostly written in Chinese, Japanese or Korean script. */
export function isCjkText(text: string): boolean {
  return /[぀-ヿ㐀-鿿가-힯豈-﫿]/.test(text)
}

/**
 * The language a card answers a person in: the language they wrote in when
 * the text shows it, else `fallback`. A card follows the person in the chat,
 * not the host's own UI language; a message with no words at all ("17*23")
 * says nothing and keeps the fallback.
 */
export function larkReplyLocale(text: string | undefined, fallback: string | undefined): string {
  if (text && isCjkText(text)) return "zh-CN"
  if (text && /[A-Za-z]{3,}/.test(text)) return "en"
  return fallback || "zh-CN"
}

/**
 * Feishu Card 2.0 `<local_datetime>` tag: renders a Unix millisecond timestamp
 * in each viewer's own device timezone and locale.
 */
export function larkLocalDatetime(
  timestampMs: number,
  formatType: "date_num" | "date_short" | "date" | "week_short" | "time" | "time_sec" = "date_short"
): string {
  const ms = Number.isFinite(timestampMs) ? Math.max(0, Math.round(timestampMs)) : 0
  return `<local_datetime millisecond='${ms}' format_type='${formatType}'></local_datetime>`
}

/** Compact local date + time pair, e.g. "Dec 9 09:30" in the viewer's timezone. */
export function larkLocalDateTimePair(timestampMs: number): string {
  return `${larkLocalDatetime(timestampMs, "date_short")} ${larkLocalDatetime(timestampMs, "time")}`
}

const PERSON_ID_PATTERN = /^o[un]_[A-Za-z0-9]+$/

/** Native Feishu avatar capsule (`person`) when given a valid open_id/union_id. */
export function larkPersonCapsule(
  userId: string,
  options: { size?: "extra_small" | "small" | "medium"; showName?: boolean } = {}
): Record<string, unknown> | null {
  const trimmed = userId.trim()
  if (!PERSON_ID_PATTERN.test(trimmed)) return null
  return {
    tag: "person",
    user_id: trimmed,
    size: options.size ?? "extra_small",
    show_avatar: true,
    show_name: options.showName ?? true,
    style: "capsule",
  }
}

export interface LarkInteractiveContainerInput {
  elements: Record<string, unknown>[]
  behaviors?: Record<string, unknown>[]
  backgroundStyle?: string
  borderColor?: string
  hasBorder?: boolean
  cornerRadius?: string
  padding?: string
  margin?: string
  direction?: "vertical" | "horizontal"
  verticalSpacing?: string
  horizontalSpacing?: string
  hoverTips?: string
  width?: "fill" | "auto"
  elementId?: string
}

/**
 * Native Card 2.0 `interactive_container`: bordered/tinted clickable card tile.
 *
 * Per Feishu Card JSON 2.0 (`containers.md`), `behaviors` is required on
 * `interactive_container`. When called without `behaviors` (pure visual tile),
 * this automatically degrades to a styled `column_set` so non-interactive
 * cards never emit schema-invalid empty `interactive_container` elements.
 */
export function larkInteractiveContainer(
  input: LarkInteractiveContainerInput
): Record<string, unknown> {
  if (!input.behaviors || input.behaviors.length === 0) {
    return {
      tag: "column_set",
      ...(input.elementId ? { element_id: input.elementId } : {}),
      flex_mode: "none",
      ...(input.backgroundStyle ? { background_style: input.backgroundStyle } : {}),
      ...(input.margin ? { margin: input.margin } : {}),
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: input.padding ?? "8px 12px 8px 12px",
          ...(input.verticalSpacing ? { vertical_spacing: input.verticalSpacing } : {}),
          elements: input.elements,
        },
      ],
    }
  }
  return {
    tag: "interactive_container",
    ...(input.elementId ? { element_id: input.elementId } : {}),
    width: input.width ?? "fill",
    direction: input.direction ?? "vertical",
    ...(input.backgroundStyle ? { background_style: input.backgroundStyle } : {}),
    has_border: input.hasBorder ?? Boolean(input.borderColor),
    ...(input.borderColor ? { border_color: input.borderColor } : {}),
    ...(input.cornerRadius ? { corner_radius: input.cornerRadius } : {}),
    padding: input.padding ?? "8px 12px 8px 12px",
    ...(input.margin ? { margin: input.margin } : {}),
    ...(input.verticalSpacing ? { vertical_spacing: input.verticalSpacing } : {}),
    ...(input.horizontalSpacing ? { horizontal_spacing: input.horizontalSpacing } : {}),
    ...(input.hoverTips ? { hover_tips: { tag: "plain_text", content: input.hoverTips } } : {}),
    behaviors: input.behaviors,
    elements: input.elements,
  }
}

/**
 * Editorial zero-chrome eyebrow row (`margin: "-4px 0 -2px 0"`): quiet label on
 * the left, optional right-aligned status/elapsed readout.
 */
export function larkEyebrowRow(
  leftMarkdown: string,
  rightMarkdown?: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    margin: "-4px 0 -2px 0",
    ...extra,
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [{ tag: "markdown", content: leftMarkdown, text_size: "notation" }],
      },
      ...(rightMarkdown
        ? [
            {
              tag: "column",
              width: "auto",
              horizontal_align: "right",
              vertical_align: "center",
              elements: [
                {
                  tag: "markdown",
                  content: rightMarkdown,
                  text_size: "notation",
                  text_align: "right",
                },
              ],
            },
          ]
        : []),
    ],
  }
}

/**
 * Tight bottom bar separated by a hairline `hr`: left metadata/mention, right
 * compact controls. Mirrors `aiden-bot`'s `footer_row` spacing.
 */
export function larkFooterBar(
  leftElements: Record<string, unknown>[],
  rightElements: Record<string, unknown>[],
  extra: Record<string, unknown> = {}
): Record<string, unknown>[] {
  if (leftElements.length === 0 && rightElements.length === 0) return []
  return [
    { tag: "hr", margin: "2px 0 -2px 0" },
    {
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "4px",
      margin: "-2px 0 -4px 0",
      ...extra,
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: leftElements,
        },
        ...rightElements.map((element) => ({
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [element],
        })),
      ],
    },
  ]
}

const FEISHU_APPLINK_HOSTS = new Set(["applink.feishu.cn", "applink.larkoffice.com"])

/**
 * Wrap an `http(s)://` URL in Feishu's 800px desktop sidebar AppLink so detail
 * pages slide open beside the chat instead of kicking the user out of Feishu.
 * Existing AppLinks and non-HTTP URLs pass through safely.
 */
export function larkSidebarUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!/^https:\/\//i.test(trimmed)) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (FEISHU_APPLINK_HOSTS.has(parsed.hostname)) return trimmed
    return `https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&width=800&url=${encodeURIComponent(trimmed)}`
  } catch {
    return trimmed
  }
}

/** Colored health pulse dot strip (`● ● ● ✕ ●`) for recent task/check history. */
export function larkHealthDots(outcomes: readonly ("success" | "failed" | "skipped")[]): string {
  return outcomes
    .map((outcome) => {
      if (outcome === "success") return "<font color='green'>●</font>"
      if (outcome === "failed") return "<font color='red'>●</font>"
      return "<font color='grey'>○</font>"
    })
    .join(" ")
}

/**
 * Compact VChart `circularProgress` component for workflow/goal progress rings.
 * Embeddable inside a `column_set` column in Feishu 7.10+.
 */
export function larkCircularProgressChart(
  ratio: number,
  label: string,
  heightPx = 88
): Record<string, unknown> {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  const pct = Math.round(clamped * 100)
  return {
    tag: "chart",
    preview: false,
    height: `${Math.max(56, Math.min(240, Math.round(heightPx)))}px`,
    color_theme: "brand",
    chart_spec: {
      type: "circularProgress",
      data: { values: [{ type: label, value: clamped }] },
      valueField: "value",
      categoryField: "type",
      seriesField: "type",
      radius: 0.92,
      innerRadius: 0.68,
      cornerRadius: 12,
      indicator: {
        visible: true,
        title: { visible: true, style: { text: `${pct}%`, fontSize: 15, fontWeight: 600 } },
      },
      legends: { visible: false },
    },
  }
}

/**
 * Compact VChart `linearProgress` bar for multi-node workflow completion.
 */
export function larkLinearProgressChart(
  ratio: number,
  label: string,
  heightPx = 56
): Record<string, unknown> {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  const pct = Math.round(clamped * 100)
  return {
    tag: "chart",
    preview: false,
    height: `${Math.max(44, Math.min(160, Math.round(heightPx)))}px`,
    color_theme: "brand",
    chart_spec: {
      type: "linearProgress",
      direction: "horizontal",
      data: { values: [{ type: label, value: clamped, text: `${pct}%` }] },
      xField: "value",
      yField: "type",
      seriesField: "type",
      cornerRadius: 8,
      bandWidth: 10,
      axes: [
        { orient: "left", domainLine: { visible: false }, tick: { visible: false } },
        { orient: "bottom", visible: false, range: { min: 0, max: 1 } },
      ],
      legends: { visible: false },
    },
  }
}

/**
 * Compact VChart horizontal `bar` chart comparing per-node workflow durations
 * (zero image upload; highlights slowest bottleneck nodes cleanly).
 */
export function larkDurationBarChart(
  items: ReadonlyArray<{ name: string; seconds: number; status?: string }>,
  heightPx = 156
): Record<string, unknown> {
  const values = items.slice(0, 8).map((item) => ({
    node: item.name.slice(0, 20),
    seconds: Math.max(0.1, Math.round(item.seconds * 10) / 10),
    status: item.status ?? "completed",
  }))
  return {
    tag: "chart",
    preview: false,
    height: `${Math.max(100, Math.min(260, Math.round(heightPx)))}px`,
    color_theme: "brand",
    chart_spec: {
      type: "bar",
      direction: "horizontal",
      data: { values },
      xField: "seconds",
      yField: "node",
      seriesField: "status",
      bar: { style: { cornerRadius: 4 } },
      label: { visible: true, position: "right" },
      axes: [
        { orient: "left", domainLine: { visible: false }, tick: { visible: false } },
        { orient: "bottom", title: { visible: false } },
      ],
      legends: { visible: false },
    },
  }
}

/**
 * Compact VChart `area` sparkline for 7-day success rate / latency trends.
 */
export function larkAreaSparklineChart(
  points: ReadonlyArray<{ label: string; value: number }>,
  heightPx = 110
): Record<string, unknown> {
  return {
    tag: "chart",
    preview: false,
    height: `${Math.max(84, Math.min(200, Math.round(heightPx)))}px`,
    color_theme: "brand",
    chart_spec: {
      type: "area",
      data: { values: points.slice(0, 14).map((p) => ({ day: p.label, rate: p.value })) },
      xField: "day",
      yField: "rate",
      point: { visible: true, style: { size: 4 } },
      line: { style: { lineWidth: 2, curveType: "monotone" } },
      axes: [
        { orient: "left", min: 0, max: 100, tick: { tickCount: 3 } },
        { orient: "bottom", domainLine: { visible: false }, tick: { visible: false } },
      ],
      legends: { visible: false },
    },
  }
}
